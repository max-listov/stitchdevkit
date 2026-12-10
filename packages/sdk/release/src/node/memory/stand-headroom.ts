import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstanceSchema } from 'stitchkit/process';
import type { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import {
  declaredPausableStands,
  type ReleaseMemory,
} from '../policy/release-memory-contract.ts';
import { readPauseHistory } from './pause-history.ts';
import {
  buildStandKindsForStands,
  narrowPauseRecord,
  pausingProcess,
  type ReleaseMemoryPause,
  type ReleaseMemoryPauseContext,
  type ReleaseMemoryPauseRunContext,
  readPauseContext,
  readReleaseMemoryPauseOrNull,
  removePauseContext,
  writePause,
  writePauseContext,
} from './pause-records.ts';
import {
  type ReleaseMemoryPauseRestoreOptions,
  restoreOrRecoverPausedStands,
} from './pause-restore.ts';
import {
  settleReturnedStands,
  standsSystemdHolds,
  sweepOrphanedPauseContexts,
} from './pause-settle.ts';
import { type PausingProcess, RETURN_SETTLE_MS } from './stand-pause.ts';
import { type SystemdStandControl, systemSystemd } from './systemd-stand-control.ts';

/**
 * How long after starting a returned development stand it is still considered warming up.
 *
 * Returning a stand exits as soon as the process spawns, while Next.js / Bun development servers
 * grow from tens of MiB to multi-GiB over the next 1–2 minutes. A queued heavy run measuring
 * memory inside this window sees cold RSS rather than the committed footprint and can admit
 * without pausing stands, overflowing the shared slice's `MemoryMax` once those stands finish
 * warming up.
 */
export const STAND_WARMUP_MS = 120_000;

export interface PreparedHeadroomStands {
  /** Orphaned pausable stands adopted directly into this process's pause record without restarting them. */
  adopted: string[];
  /** Online pausable stands started by DevKit within `STAND_WARMUP_MS` whose cold RSS cannot be trusted. */
  warming: string[];
  /** Disarm `restoreAdopted` once `pauseStandsForRun` persists a combined record replacing the adopted one. */
  disarmAdoptedRestore: () => void;
  /** Idempotent restore for `adopted` stands when no later `pauseStandsForRun` takes over the record. */
  restoreAdopted: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void>;
}

async function stoppedHeldSet(
  control: Pick<SystemdStandControl, 'online' | 'held'>,
  names: readonly string[],
): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const alreadyOnline = new Set(await control.online(names));
  const notOnline = names.filter((name) => !alreadyOnline.has(name));
  const { present } = await standsSystemdHolds(control, notOnline);
  return new Set(present);
}

type OrphanPause = { record: string; pause: ReleaseMemoryPause };

interface OrphanAdoptionInput {
  orphans: readonly OrphanPause[];
  pausableOrder: readonly string[];
  pausableSet: ReadonlySet<string>;
  reasonByName: ReadonlyMap<string, string>;
  records: string;
  systemd: SystemdStandControl;
  report: (line: string) => void;
  runContext?: ReleaseMemoryPauseRunContext;
  nowMs: number;
  isDisarmed: () => boolean;
}

interface ClassifiedOrphanPauses {
  adopted: string[];
  adoptedFromPids: ReadonlySet<number>;
  perOrphanNonAdoptable: Array<{ orphan: OrphanPause; nonAdoptable: string[] }>;
}

/** Which orphaned stands this run can take over as they stand, and which must be recovered. Writes nothing. */
async function classifyOrphanPauses(
  input: OrphanAdoptionInput,
): Promise<ClassifiedOrphanPauses> {
  const orphanUnits = new Set<string>();
  for (const orphan of input.orphans) {
    for (const stand of orphan.pause.stands) {
      orphanUnits.add(stand);
    }
  }

  const stoppedAndHeld = await stoppedHeldSet(input.systemd, [...orphanUnits]);

  const adoptedSet = new Set<string>();
  const adoptedFromPids = new Set<number>();
  const perOrphanNonAdoptable: Array<{
    orphan: { record: string; pause: ReleaseMemoryPause };
    nonAdoptable: string[];
  }> = [];

  for (const orphan of input.orphans) {
    const nonAdoptable: string[] = [];
    for (const stand of orphan.pause.stands) {
      if (input.pausableSet.has(stand) && stoppedAndHeld.has(stand)) {
        adoptedSet.add(stand);
        adoptedFromPids.add(orphan.pause.pid);
      } else {
        nonAdoptable.push(stand);
      }
    }
    perOrphanNonAdoptable.push({ orphan, nonAdoptable });
  }

  const adopted = input.pausableOrder.filter((name) => adoptedSet.has(name));
  return { adopted, adoptedFromPids, perOrphanNonAdoptable };
}

/**
 * Writes this process's record holding the adopted stands, and returns the restore that gives them
 * back. From the moment the record is written the caller owns the return: every later step of the
 * preparation runs inside the one `try` that returns the adopted stands when it fails.
 */
async function writeAdoptedPause(
  input: OrphanAdoptionInput,
  adopted: readonly string[],
  adoptedFromPids: ReadonlySet<number>,
): Promise<{
  restoreAdopted: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void>;
  ownContext: ReleaseMemoryPauseContext;
}> {
  const ownRecord = path.join(input.records, `${process.pid}.json`);
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed') {
    throw new Error('release-memory-owner-unobservable', { cause: own.cause });
  }
  const mode = process.platform === 'linux' ? 0o2770 : 0o750;
  await mkdirExactMode(input.records, { mode, recursive: true });
  const pausedAt = new Date(input.nowMs).toISOString();
  const reasons: Record<string, string> = {};
  for (const stand of adopted) {
    const reason = input.reasonByName.get(stand);
    if (reason !== undefined) reasons[stand] = reason;
  }
  const ownPause: ReleaseMemoryPause = {
    schema: 'release-memory-pause/v1',
    pid: process.pid,
    process: own.instance,
    stands: [...adopted],
    standKinds: buildStandKindsForStands(adopted),
    pausedAt,
  };
  const ownContext: ReleaseMemoryPauseContext = {
    schema: 'release-memory-pause-context/v1',
    pid: process.pid,
    process: own.instance,
    pausedAt,
    admissionId: input.runContext?.admissionId ?? null,
    label: input.runContext?.label ?? null,
    project: input.runContext?.project ?? null,
    kind: input.runContext?.kind ?? null,
    reasons,
  };
  /* Write the successor hold before clearing any dead owner's file so a crash never strands stands. */
  await writePauseContext(input.records, ownContext);
  await writePause(ownRecord, ownPause);

  let settled: Promise<void> | undefined;
  const restoreAdopted = (options?: ReleaseMemoryPauseRestoreOptions): Promise<void> => {
    if (input.isDisarmed()) return Promise.resolve();
    if (settled) return settled;
    settled = restoreOrRecoverPausedStands({
      mode: 'restore',
      records: input.records,
      record: ownRecord,
      pause: ownPause,
      context: ownContext,
      control: input.systemd,
      report: input.report,
      interrupted: Boolean(options?.interrupted),
      detail: options?.detail ?? null,
    }).then(() => {});
    return settled;
  };

  const deadOwners = [...adoptedFromPids].sort((a, b) => a - b).join(', ');
  input.report(
    `→ release memory: adopted paused stand(s) ${adopted.join(', ')} from exited process ${deadOwners} without restarting them`,
  );
  return { restoreAdopted, ownContext };
}

/** Starts again, or clears, what the exited owners held and this run did not adopt; returns the declared stands started. */
async function recoverNonAdoptablePauses(
  input: OrphanAdoptionInput,
  perOrphanNonAdoptable: ClassifiedOrphanPauses['perOrphanNonAdoptable'],
  ownContext: ReleaseMemoryPauseContext | null,
): Promise<string[]> {
  const recentlyReturned: string[] = [];
  for (const { orphan, nonAdoptable } of perOrphanNonAdoptable) {
    const samePidReused = orphan.pause.pid === process.pid && ownContext !== null;
    if (nonAdoptable.length > 0) {
      // tolerates: corrupt pause context sidecar must not block settling non-adoptable orphaned stands.
      const context = await readPauseContext(input.records, orphan.pause).catch(
        () => null,
      );
      const narrowed = narrowPauseRecord(orphan.pause, nonAdoptable);
      const started = await restoreOrRecoverPausedStands({
        mode: 'recover',
        records: input.records,
        record: samePidReused
          ? path.join(input.records, `.recover-${orphan.pause.pid}.json`)
          : orphan.record,
        pause: narrowed,
        context,
        control: input.systemd,
        report: input.report,
        interrupted: true,
        detail: 'recovered-after-owner-exit',
        nowMs: input.nowMs,
      });
      for (const stand of started) {
        if (input.pausableSet.has(stand)) {
          recentlyReturned.push(stand);
        }
      }
      if (samePidReused && ownContext !== null) {
        /* `restoreOrRecoverPausedStands` removes `context/<pid>.json` on recovery; preserve the adopted sidecar on PID reuse. */
        await writePauseContext(input.records, ownContext);
      }
    } else if (!samePidReused) {
      await rm(orphan.record, { force: true });
      await removePauseContext(input.records, orphan.pause.pid);
    }
  }

  return recentlyReturned;
}

/**
 * Prepare existing stand pause records before a heavy run measures headroom:
 *
 * 1. Orphaned pauses from exited processes whose stands still match `memory` and are still
 *    stopped are adopted directly into this process's `<pid>.json` instead of being restarted
 *    right before a heavy run. Stands already online, gone, or no longer declared are
 *    recovered/logged normally.
 * 2. Stands recently started by DevKit (`returnedAt` on active settling records or `endedAt` in
 *    `history.jsonl` within `warmupMs`) that are currently online are reported in `warming` so
 *    headroom admission does not trust their cold startup RSS.
 * 3. Settled `returnedAt` records are judged via `settleReturnedStands` only while no pause is
 *    actively held (neither another running process nor stands just adopted by this run).
 * 4. A failure of any step after the adoption record is written, the recovery of the stands
 *    that could not be adopted included, returns the adopted stands before it is thrown: the
 *    caller has no restore to call for a preparation that did not answer.
 */
export async function prepareHeadroomStands(input: {
  memory: ReleaseMemory;
  records: string;
  systemd?: SystemdStandControl;
  report: (line: string) => void;
  runContext?: ReleaseMemoryPauseRunContext;
  owner?: (
    pid: number,
    instance: z.infer<typeof ProcessInstanceSchema>,
  ) => Promise<PausingProcess>;
  now?: () => number;
  warmupMs?: number;
}): Promise<PreparedHeadroomStands> {
  const systemd = input.systemd ?? systemSystemd;
  const ownerCheck = input.owner ?? pausingProcess;
  const nowMs = (input.now ?? Date.now)();
  const warmupMs = input.warmupMs ?? STAND_WARMUP_MS;
  const declared = declaredPausableStands(input.memory);
  const pausableOrder = declared.map((entry) => entry.name);
  const pausableSet = new Set(pausableOrder);
  const reasonByName = new Map(declared.map((entry) => [entry.name, entry.reason]));

  const names = await orNullWhenAbsent(() => readdir(input.records));
  const orphans: Array<{ record: string; pause: ReleaseMemoryPause }> = [];
  const returned: Array<{
    record: string;
    pause: ReleaseMemoryPause;
    returnedAt: string;
  }> = [];
  let pauseRunning = false;

  for (const name of (names ?? []).filter((entry) => entry.endsWith('.json')).sort()) {
    const record = path.join(input.records, name);
    const pause = await readReleaseMemoryPauseOrNull(record);
    if (pause === null) continue;
    if (pause.returnedAt !== undefined) {
      returned.push({ record, pause, returnedAt: pause.returnedAt });
      continue;
    }
    const status = await ownerCheck(pause.pid, pause.process);
    if (status === 'running') {
      pauseRunning = true;
      continue;
    }
    if (status === 'unknown') {
      input.report(
        `→ release memory: ${pause.stands.join(', ')} paused at ${pause.pausedAt} by process ${pause.pid}, which cannot be told running or gone; left paused (${record})`,
      );
      continue;
    }
    orphans.push({ record, pause });
  }

  let adopted: string[] = [];
  let adoptedDisarmed = false;
  const disarmAdoptedRestore = () => {
    adoptedDisarmed = true;
  };
  let restoreAdopted: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void> =
    async () => {};
  const recentlyReturnedSet = new Set<string>();

  const adoption: OrphanAdoptionInput = {
    orphans,
    pausableOrder,
    pausableSet,
    reasonByName,
    records: input.records,
    systemd,
    report: input.report,
    ...(input.runContext ? { runContext: input.runContext } : {}),
    nowMs,
    isDisarmed: () => adoptedDisarmed,
  };
  const classified = orphans.length > 0 ? await classifyOrphanPauses(adoption) : null;

  let warming: string[] = [];
  try {
    if (classified !== null) {
      let ownContext: ReleaseMemoryPauseContext | null = null;
      if (classified.adopted.length > 0) {
        const written = await writeAdoptedPause(
          adoption,
          classified.adopted,
          classified.adoptedFromPids,
        );
        adopted = classified.adopted;
        restoreAdopted = written.restoreAdopted;
        ownContext = written.ownContext;
      }
      const recovered = await recoverNonAdoptablePauses(
        adoption,
        classified.perOrphanNonAdoptable,
        ownContext,
      );
      for (const stand of recovered) recentlyReturnedSet.add(stand);
    }

    for (const one of returned) {
      const ageMs = nowMs - Date.parse(one.returnedAt);
      if (ageMs < warmupMs) {
        for (const stand of one.pause.stands) {
          if (pausableSet.has(stand)) {
            recentlyReturnedSet.add(stand);
          }
        }
      }
      if (pauseRunning || adopted.length > 0) {
        input.report(
          `→ release memory: ${one.pause.stands.join(', ')} returned at ${one.returnedAt} are not judged while another release holds stands paused`,
        );
        continue;
      }
      const restarted = await settleReturnedStands({
        ...one,
        records: input.records,
        control: systemd,
        report: input.report,
        now: nowMs,
        settleMs: RETURN_SETTLE_MS,
      });
      for (const stand of restarted) {
        if (pausableSet.has(stand)) {
          recentlyReturnedSet.add(stand);
        }
      }
    }

    // tolerates: unreadable pause history falls back to active returnedAt records for warmup detection.
    const recentHistory = await readPauseHistory(input.records, {
      nowMs,
      windowMs: warmupMs,
    }).catch(() => []);
    for (const entry of recentHistory) {
      if (entry.outcome !== 'returned' && entry.outcome !== 'started-again') continue;
      if (nowMs - Date.parse(entry.endedAt) >= warmupMs) continue;
      for (const stand of entry.stands) {
        if (pausableSet.has(stand.name)) recentlyReturnedSet.add(stand.name);
      }
    }

    const adoptedLookup = new Set(adopted);
    const warmingCandidates = pausableOrder.filter(
      (name) => recentlyReturnedSet.has(name) && !adoptedLookup.has(name),
    );
    warming = warmingCandidates.length > 0 ? await systemd.online(warmingCandidates) : [];

    await sweepOrphanedPauseContexts(input.records, ownerCheck);
  } catch (error) {
    /* Admission goes on without this preparation, so the stands it adopted come back now. */
    input.report(
      `→ release memory: preparing the stands failed after ${adopted.length > 0 ? `adopting ${adopted.join(', ')}, which are returned now` : 'adopting nothing'}: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (adopted.length > 0 && !adoptedDisarmed) await restoreAdopted();
    throw error;
  }
  return { adopted, warming, disarmAdoptedRestore, restoreAdopted };
}
