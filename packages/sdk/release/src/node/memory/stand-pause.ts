import { existsSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstanceSchema } from 'stitchkit/process';
import type { z } from 'zod';
import { requireExitZero, runFiniteCommand } from '../../../../src/command.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { runStageCommand } from '../../engine/command.ts';
import { pm2DaemonProbe, readPm2HostInventory } from '../../host-apps/pm2/inventory.ts';
import {
  declaredPausableStands,
  RELEASE_MEMORY_FILE,
  type ReleaseMemory,
  ReleaseMemoryFileSchema,
  readSystemPm2Held,
  releaseMemoryHasPm2,
  releaseMemoryHasSystemd,
  releaseMemoryStandKinds,
} from '../policy/release-memory-contract.ts';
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
import {
  bindStandControl,
  type SystemdStandControl,
  systemSystemd,
} from './systemd-stand-control.ts';

/** Under a node or release state root: one record per process that paused stands. */
export const RELEASE_MEMORY_PAUSES = 'release-memory-pauses';

export function readReleaseMemory(directory: string): ReleaseMemory | null {
  const file = path.join(directory, RELEASE_MEMORY_FILE);
  if (!existsSync(file)) return null;
  const parsed = ReleaseMemoryFileSchema.safeParse(
    JSON.parse(readFileSync(file, 'utf8')),
  );
  if (!parsed.success)
    throw new Error(
      `release-memory-unreadable: ${file}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')}`,
    );
  return parsed.data;
}

export type Pm2Control = {
  /** The names among `names` PM2 runs now. */
  online(names: readonly string[]): Promise<string[]>;
  stop(names: readonly string[]): Promise<void>;
  start(names: readonly string[]): Promise<void>;
  /**
   * The names among `names` PM2 holds and has given up on or is failing to keep up; null when
   * PM2 cannot be read. A stand somebody stopped is not one of them.
   */
  fallen(names: readonly string[]): Promise<string[] | null>;
  /** Every app PM2 holds, in any state (its own modules are not apps); null when it cannot be read. */
  held(names?: readonly string[]): Promise<string[] | null>;
};

/** What PM2 calls an app it runs, is bringing up, or holds stopped because it was asked to. */
const NOT_FALLEN = ['online', 'launching', 'stopping', 'stopped'];

/**
 * The names among `names` PM2 holds in any other state: `errored`, and `waiting restart`, which is
 * what PM2 shows for an app with a restart delay once it has given up on it. A name PM2 does not
 * hold is not fallen: there is nothing to start.
 */
export function fallenAmong(
  names: readonly string[],
  processes: ReadonlyArray<{ name?: string; pm2_env: { status?: string } }>,
): string[] {
  return names.filter((name) =>
    processes.some(
      (app) => app.name === name && !NOT_FALLEN.includes(app.pm2_env.status ?? ''),
    ),
  );
}

/**
 * How long after its return a stand is left before it is judged. PM2 gives up on an app after
 * ten starts that each ended inside a second, which took twenty seconds on the stand that showed
 * this: its port was in use for that long while every stand started at once.
 */
export const RETURN_SETTLE_MS = 30_000;

async function pm2(args: string[]) {
  return runFiniteCommand({
    argv: ['pm2', ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 8 * 1024 * 1024 } },
    timeoutMs: 60_000,
  });
}

/**
 * One PM2 call per stand, all at once, every one awaited. PM2 given ten names stops and starts
 * them one after another; a failure is reported after the others have ended, so none is left half
 * asked.
 */
export async function eachStandAtOnce(
  names: readonly string[],
  one: (name: string) => Promise<void>,
): Promise<void> {
  const outcomes = await Promise.allSettled(names.map((name) => one(name)));
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
}

async function readPm2Inventory() {
  return await readPm2HostInventory({
    capture: runStageCommand,
    command: 'pm2',
    daemon: pm2DaemonProbe('pm2'),
  });
}

export const systemPm2: Pm2Control = {
  async online(names) {
    /* Read from PM2's daemon, never `pm2 jlist`: a stopped daemon has nothing online and is not started by asking. */
    const read = await readPm2Inventory();
    if (read.status !== 'ok') return [];
    return names.filter((name) =>
      read.processes.some((app) => app.name === name && app.pm2_env.status === 'online'),
    );
  },
  async fallen(names) {
    const read = await readPm2Inventory();
    return read.status === 'ok' ? fallenAmong(names, read.processes) : null;
  },
  async held() {
    return await readSystemPm2Held();
  },
  async stop(names) {
    await eachStandAtOnce(names, async (name) => {
      requireExitZero(await pm2(['stop', name]), `pm2 stop ${name}`);
    });
  },
  async start(names) {
    await eachStandAtOnce(names, async (name) => {
      requireExitZero(await pm2(['start', name]), `pm2 start ${name}`);
    });
  },
};

/** Online stands this node does not allow pausing (kept or unlisted under declared supervisors). */
export async function onlineNonPausableStands(
  memory: ReleaseMemory | null,
  control: Pm2Control = systemPm2,
  systemd: SystemdStandControl = systemSystemd,
): Promise<string[]> {
  if (memory === null) {
    const held = await control.held();
    if (held === null || held.length === 0) return [];
    return await control.online(held);
  }
  const result: string[] = [];
  if (releaseMemoryHasPm2(memory)) {
    const held = await control.held();
    if (held !== null && held.length > 0) {
      const pausablePm2 = new Set((memory.pausePm2 ?? []).map((entry) => entry.name));
      const candidates = held.filter((name) => !pausablePm2.has(name));
      if (candidates.length > 0) result.push(...(await control.online(candidates)));
    }
  }
  if (releaseMemoryHasSystemd(memory)) {
    const pausableSystemd = new Set(
      (memory.pauseSystemd ?? []).map((entry) => entry.unit),
    );
    const candidateSet = new Set((memory.keepSystemd ?? []).map((entry) => entry.unit));
    if (memory.systemdSlice !== undefined) {
      const sliceUnits = await systemd.sliceServices(memory.systemdSlice);
      if (sliceUnits !== null) {
        for (const unit of sliceUnits) {
          if (!pausableSystemd.has(unit)) candidateSet.add(unit);
        }
      }
    }
    const candidates = [...candidateSet];
    if (candidates.length > 0) result.push(...(await systemd.online(candidates)));
  }
  return result;
}

/**
 * Pause the declared stands that run now; returns the paused stand names and the `restore` that
 * starts them again. When `stopWhen` is supplied, stands are paused one by one in declared order
 * (`pausePm2`, then `pauseSystemd`) and pausing stops as soon as `stopWhen()` returns `true` so
 * later stands are left untouched. `restore` runs once however often and from wherever it is
 * called, and any failure or abort while pausing immediately restores the stands stopped so far.
 */
export async function pauseStandsForRun(input: {
  memory: ReleaseMemory;
  pm2?: Pm2Control;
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
  const pm2Control = input.pm2 ?? systemPm2;
  const systemdControl = input.systemd ?? systemSystemd;
  const declared = declaredPausableStands(input.memory);
  const reasonByName = new Map(declared.map((entry) => [entry.name, entry.reason]));
  const kindsByName = releaseMemoryStandKinds(input.memory);
  const control = bindStandControl({
    pm2: pm2Control,
    systemd: systemdControl,
    standKinds: kindsByName,
  });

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
    const standKinds = buildStandKindsForStands(paused, kindsByName);
    currentPause = {
      schema: 'release-memory-pause/v1',
      pid: process.pid,
      process: own.instance,
      stands: [...paused],
      ...(standKinds === undefined ? {} : { standKinds }),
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
      control: bindStandControl({
        pm2: pm2Control,
        systemd: systemdControl,
        standKinds: pauseSnapshot.standKinds,
      }),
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
  pm2?: Pm2Control;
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
  const pm2Control = input.pm2 ?? systemPm2;
  const systemdControl = input.systemd ?? systemSystemd;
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
    /* A stand already running is left alone: PM2 restarts an app it is asked to start again. */
    const recovered = await restoreOrRecoverPausedStands({
      mode: 'recover',
      records: input.records,
      record,
      pause,
      context,
      control: bindStandControl({
        pm2: pm2Control,
        systemd: systemdControl,
        standKinds: pause.standKinds,
      }),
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
        control: bindStandControl({
          pm2: pm2Control,
          systemd: systemdControl,
          standKinds: one.pause.standKinds,
        }),
        report: input.report,
        now: (input.now ?? Date.now)(),
        settleMs: RETURN_SETTLE_MS,
      })),
    );
  }
  await sweepOrphanedPauseContexts(input.records, input.owner ?? pausingProcess);
  return started;
}
