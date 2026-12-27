import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstanceSchema } from 'stitchkit/process';
import type { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import {
  declaredPausableStands,
  type ReleaseMemory,
} from '../policy/release-memory-contract.ts';
import { NodeSettingsRefusal, readNodeSettings } from '../settings/node-settings.ts';
import {
  buildStandKindsForStands,
  pausingProcess,
  type ReleaseMemoryPause,
  type ReleaseMemoryPauseContext,
  type ReleaseMemoryPauseRunContext,
  readPauseContext,
  readReleaseMemoryPauseOrNull,
  writePause,
  writePauseContext,
} from './pause-records.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
  restoreOrRecoverPausedStands,
} from './pause-restore.ts';
import { settleReturnedStands, sweepOrphanedPauseContexts } from './pause-settle.ts';
import { type SystemdStandControl, systemSystemd } from './systemd-stand-control.ts';

/** Under a node or release state root: one record per process that paused stands. */
export const RELEASE_MEMORY_PAUSES = 'release-memory-pauses';

/** The services a run may stop for memory and the ones it may not, or `null` when neither is named. */
export function readReleaseMemory(settingsDirectory: string): ReleaseMemory | null {
  return readNodeSettings(settingsDirectory, (settings) => {
    const pauseSystemd = standsOf(settings['pause-stands']);
    const keepSystemd = standsOf(settings['keep-stands']);
    if (pauseSystemd.length === 0 && keepSystemd.length === 0) return null;
    const both = keepSystemd.filter(({ unit }) => unit in settings['pause-stands']);
    if (both.length > 0)
      throw new NodeSettingsRefusal(
        'node-settings-unreadable',
        `${both.map(({ unit }) => unit).join(', ')} is in pause-stands and in keep-stands; a service is paused or kept`,
      );
    return { pauseSystemd, keepSystemd, systemdSlice: settings['stand-slice'] ?? null };
  });
}

const standsOf = (stands: Readonly<Record<string, string>>) =>
  Object.entries(stands).map(([unit, reason]) => ({ unit, reason }));

/**
 * How long after its return a stand is left before it is judged. A stand that enters a rapid
 * crash-loop after start may take up to twenty seconds to hit systemd's start limit, so judging
 * happens thirty seconds after return.
 */
export const RETURN_SETTLE_MS = 30_000;

/**
 * Pause the declared systemd stands that run now; returns the paused stand names and the `restore`
 * that starts them again. When `stopWhen` is supplied, stands are paused one by one in declared
 * `pauseSystemd` order and pausing stops as soon as `stopWhen()` returns `true` so later stands
 * are left untouched. `restore` runs once however often and from wherever it is called, and any
 * failure or abort while pausing immediately restores the stands stopped so far.
 */
export async function pauseStandsForRun(input: {
  memory: ReleaseMemory;
  systemd?: SystemdStandControl;
  report: (line: string) => void;
  records: string;
  runContext?: ReleaseMemoryPauseRunContext;
  /** Stands already paused by an earlier incremental step in this same process. */
  previouslyPaused?: readonly string[];
  /**
   * Stands that must be paused before `stopWhen` can terminate incremental pausing early
   * (for example, recently returned stands still warming up whose cold RSS cannot be trusted).
   */
  mustPause?: readonly string[];
  /** Stop pausing additional stands as soon as this predicate returns true (incremental mode). */
  stopWhen?: () => Promise<boolean>;
  /** Abort signal checked before and between stand stops; restores already-paused stands on abort. */
  signal?: AbortSignal;
  /** Called once this call persists `<pid>.json`, taking over responsibility for `previouslyPaused`. */
  onTakeOver?: () => void;
}): Promise<{
  paused: string[];
  newlyPaused: string[];
  restore: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void>;
}> {
  const control = input.systemd ?? systemSystemd;
  const declared = declaredPausableStands(input.memory);
  const reasonByName = new Map(declared.map((entry) => [entry.name, entry.reason]));

  const prior = [...(input.previouslyPaused ?? [])];
  const priorSet = new Set(prior);
  const onlineCandidates = (
    await control.online(declared.map((entry) => entry.name))
  ).filter((name) => !priorSet.has(name));
  const mustPauseSet = new Set(
    (input.mustPause ?? []).filter((name) => onlineCandidates.includes(name)),
  );
  const candidates =
    mustPauseSet.size === 0
      ? onlineCandidates
      : [
          ...onlineCandidates.filter((name) => mustPauseSet.has(name)),
          ...onlineCandidates.filter((name) => !mustPauseSet.has(name)),
        ];
  if (candidates.length === 0)
    return { paused: prior, newlyPaused: [], restore: async () => {} };
  input.signal?.throwIfAborted();
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('release-memory-owner-unobservable', { cause: own.cause });
  const record = path.join(input.records, `${process.pid}.json`);
  const mode = process.platform === 'linux' ? 0o2770 : 0o750;
  await mkdirExactMode(input.records, { mode, recursive: true });
  const pausedAt = new Date().toISOString();

  const paused: string[] = [...prior];
  const newlyPaused: string[] = [];
  let currentPause: ReleaseMemoryPause | null = null;
  let currentContext: ReleaseMemoryPauseContext | null = null;

  const persistCurrent = async () => {
    const reasons: Record<string, string> = {};
    for (const name of paused) {
      const reason = reasonByName.get(name);
      if (reason !== undefined) reasons[name] = reason;
    }
    currentPause = {
      schema: 'release-memory-pause/v1',
      pid: process.pid,
      process: own.instance,
      stands: [...paused],
      standKinds: buildStandKindsForStands(paused),
      pausedAt,
    };
    currentContext = {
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
    await writePauseContext(input.records, currentContext);
    await writePause(record, currentPause);
    input.onTakeOver?.();
  };

  let settled: Promise<void> | undefined;
  const runRestore = (options?: ReleaseMemoryPauseRestoreOptions) => {
    if (settled) return settled;
    if (currentPause === null || paused.length === 0) return Promise.resolve();
    const pauseSnapshot = currentPause;
    const contextSnapshot = currentContext;
    settled = restoreOrRecoverPausedStands({
      mode: 'restore',
      records: input.records,
      record,
      pause: pauseSnapshot,
      context: contextSnapshot,
      control,
      report: input.report,
      interrupted: Boolean(options?.interrupted),
      detail: options?.detail ?? null,
    }).then(() => {});
    return settled;
  };

  const restoreOnFailure = async (detail: string) => {
    // tolerates: stand restore failure while rethrowing the primary pause stop/abort/measure error.
    await runRestore({ interrupted: true, detail }).catch(() => {});
  };

  const checkAborted = async () => {
    if (!input.signal?.aborted) return;
    if (paused.length > 0) {
      await restoreOnFailure(describePauseInterruption(input.signal.reason));
    }
    throw input.signal.reason;
  };

  const stopBatch = async (names: readonly string[]) => {
    try {
      await control.stop(names);
    } catch (error) {
      await restoreOnFailure(
        `pause-stop-failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    for (const name of names) {
      input.report(`→ release memory: paused ${name} — ${reasonByName.get(name) ?? ''}`);
    }
  };

  if (input.stopWhen === undefined) {
    paused.push(...candidates);
    newlyPaused.push(...candidates);
    await persistCurrent();
    await stopBatch(candidates);
    await checkAborted();
    return { paused: [...paused], newlyPaused: [...newlyPaused], restore: runRestore };
  }

  const remainingMustPause = new Set(mustPauseSet);
  for (const name of candidates) {
    await checkAborted();
    paused.push(name);
    newlyPaused.push(name);
    await persistCurrent();
    await stopBatch([name]);
    remainingMustPause.delete(name);
    if (remainingMustPause.size > 0) continue;
    let satisfied: boolean;
    try {
      satisfied = await input.stopWhen();
    } catch (error) {
      await restoreOnFailure(
        `pause-measure-failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    if (satisfied) break;
  }

  await checkAborted();
  return { paused: [...paused], newlyPaused: [...newlyPaused], restore: runRestore };
}

/** Whether the recorded process still runs: the same process, gone, or not known. */
export type PausingProcess = 'running' | 'gone' | 'unknown';

/**
 * Start again the stands a release or run paused and never returned: each recorded pause whose
 * process is gone. A pause whose process runs is its own to settle, and one whose process cannot
 * be told is left with a line saying so, because starting a running run's stands would take its
 * memory.
 */
export async function recoverReleaseMemoryPause(input: {
  records: string;
  systemd?: SystemdStandControl;
  report: (line: string) => void;
  /** Whether a recorded process still runs; the process table by default. */
  owner?: (
    pid: number,
    instance: z.infer<typeof ProcessInstanceSchema>,
  ) => Promise<PausingProcess>;
  /** The time a return is judged against; the clock by default. */
  now?: () => number;
}): Promise<string[]> {
  const control = input.systemd ?? systemSystemd;
  const names = await orNullWhenAbsent(() => readdir(input.records));
  const started: string[] = [];
  const returned: Array<{
    record: string;
    pause: ReleaseMemoryPause;
    returnedAt: string;
  }> = [];
  /* A run or release that holds stands paused now: nothing is started under it. */
  let pauseRunning = false;
  for (const name of (names ?? []).filter((entry) => entry.endsWith('.json')).sort()) {
    const record = path.join(input.records, name);
    const pause = await readReleaseMemoryPauseOrNull(record);
    if (pause === null) continue;
    if (pause.returnedAt !== undefined) {
      returned.push({ record, pause, returnedAt: pause.returnedAt });
      continue;
    }
    const owner = await (input.owner ?? pausingProcess)(pause.pid, pause.process);
    if (owner === 'running') {
      pauseRunning = true;
      continue;
    }
    if (owner === 'unknown') {
      input.report(
        `→ release memory: ${pause.stands.join(', ')} paused at ${pause.pausedAt} by process ${pause.pid}, which cannot be told running or gone; left paused (${record})`,
      );
      continue;
    }
    // tolerates: corrupt pause context sidecar must not block restarting orphaned stands.
    const context = await readPauseContext(input.records, pause).catch(() => null);
    const recovered = await restoreOrRecoverPausedStands({
      mode: 'recover',
      records: input.records,
      record,
      pause,
      context,
      control,
      report: input.report,
      interrupted: true,
      detail: 'recovered-after-owner-exit',
      nowMs: (input.now ?? Date.now)(),
    });
    started.push(...recovered);
  }
  for (const one of returned) {
    if (pauseRunning) {
      input.report(
        `→ release memory: ${one.pause.stands.join(', ')} returned at ${one.returnedAt} are not judged while another release holds stands paused`,
      );
      continue;
    }
    started.push(
      ...(await settleReturnedStands({
        ...one,
        records: input.records,
        control,
        report: input.report,
        now: (input.now ?? Date.now)(),
        settleMs: RETURN_SETTLE_MS,
      })),
    );
  }
  await sweepOrphanedPauseContexts(input.records, input.owner ?? pausingProcess);
  return started;
}
