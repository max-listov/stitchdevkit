import { existsSync, readFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstanceSchema } from 'stitchkit/process';
import type { z } from 'zod';
import { requireExitZero, runFiniteCommand } from '../../../../src/command.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { runStageCommand } from '../../engine/command.ts';
import { pm2DaemonProbe, readPm2HostInventory } from '../../host-apps/pm2/inventory.ts';
import {
  RELEASE_MEMORY_FILE,
  type ReleaseMemory,
  ReleaseMemoryFileSchema,
  readSystemPm2Held,
} from '../policy/release-memory-contract.ts';
import {
  PAUSE_CONTEXT_DIRECTORY,
  PauseContextReadError,
  pausingProcess,
  type ReleaseMemoryPause,
  type ReleaseMemoryPauseContext,
  type ReleaseMemoryPauseRunContext,
  readPauseContext,
  readPauseContextFileOrNull,
  readReleaseMemoryPauseOrNull,
  settleReturnedStands,
  writePause,
  writePauseContext,
} from './pause-records.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
  restoreOrRecoverPausedStands,
} from './pause-restore.ts';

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
  held(): Promise<string[] | null>;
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

export const systemPm2: Pm2Control = {
  async online(names) {
    /*
     * Read from PM2's own daemon, never through `pm2 jlist`: a daemon that is not running has
     * nothing online and is not started by the asking, and one that cannot be read pauses nothing.
     */
    const read = await readPm2HostInventory({
      capture: runStageCommand,
      command: 'pm2',
      daemon: pm2DaemonProbe('pm2'),
    });
    if (read.status !== 'ok') return [];
    return names.filter((name) =>
      read.processes.some((app) => app.name === name && app.pm2_env.status === 'online'),
    );
  },
  async fallen(names) {
    const read = await readPm2HostInventory({
      capture: runStageCommand,
      command: 'pm2',
      daemon: pm2DaemonProbe('pm2'),
    });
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

/** Online PM2 stands this node does not allow pausing (either in `keepPm2` or unlisted). */
export async function onlineNonPausableStands(
  memory: ReleaseMemory | null,
  control: Pm2Control = systemPm2,
): Promise<string[]> {
  const held = await control.held();
  if (held === null || held.length === 0) return [];
  const pausable = new Set(memory?.pausePm2.map((entry) => entry.name) ?? []);
  const candidates = held.filter((name) => !pausable.has(name));
  if (candidates.length === 0) return [];
  return await control.online(candidates);
}

/**
 * Pause the declared stands that run now; returns the paused stand names and the `restore` that
 * starts them again. When `stopWhen` is supplied, stands are paused one by one in `pausePm2`
 * order and pausing stops as soon as `stopWhen()` returns `true` so later stands are left
 * untouched. `restore` runs once however often and from wherever it is called, and any failure or
 * abort while pausing immediately restores the stands stopped so far.
 */
export async function pauseStandsForRun(input: {
  memory: ReleaseMemory;
  pm2?: Pm2Control;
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
  const control = input.pm2 ?? systemPm2;
  const prior = [...(input.previouslyPaused ?? [])];
  const priorSet = new Set(prior);
  const onlineCandidates = (
    await control.online(input.memory.pausePm2.map((entry) => entry.name))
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
      const reason = input.memory.pausePm2.find((entry) => entry.name === name)?.reason;
      if (reason !== undefined) reasons[name] = reason;
    }
    currentPause = {
      schema: 'release-memory-pause/v1',
      pid: process.pid,
      process: own.instance,
      stands: [...paused],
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

  const reportPaused = (name: string) => {
    const reason =
      input.memory.pausePm2.find((entry) => entry.name === name)?.reason ?? '';
    input.report(`→ release memory: paused ${name} — ${reason}`);
  };

  if (input.stopWhen === undefined) {
    paused.push(...candidates);
    newlyPaused.push(...candidates);
    await persistCurrent();
    try {
      await control.stop(candidates);
    } catch (error) {
      await restoreOnFailure(
        `pause-stop-failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    for (const name of candidates) reportPaused(name);
    if (input.signal?.aborted) {
      await restoreOnFailure(describePauseInterruption(input.signal.reason));
      throw input.signal.reason;
    }
    return { paused: [...paused], newlyPaused: [...newlyPaused], restore: runRestore };
  }

  const remainingMustPause = new Set(mustPauseSet);
  for (const name of candidates) {
    if (input.signal?.aborted) {
      if (paused.length > 0) {
        await restoreOnFailure(describePauseInterruption(input.signal.reason));
      }
      throw input.signal.reason;
    }
    paused.push(name);
    newlyPaused.push(name);
    await persistCurrent();
    try {
      await control.stop([name]);
    } catch (error) {
      await restoreOnFailure(
        `pause-stop-failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    reportPaused(name);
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

  if (input.signal?.aborted) {
    if (paused.length > 0) {
      await restoreOnFailure(describePauseInterruption(input.signal.reason));
    }
    throw input.signal.reason;
  }

  return { paused: [...paused], newlyPaused: [...newlyPaused], restore: runRestore };
}

/** Whether the recorded process still runs: the same process, gone, or not known. */
export type PausingProcess = 'running' | 'gone' | 'unknown';

export async function sweepOrphanedPauseContexts(
  records: string,
  owner: (
    pid: number,
    instance: z.infer<typeof ProcessInstanceSchema>,
  ) => Promise<PausingProcess>,
): Promise<void> {
  const contextDir = path.join(records, PAUSE_CONTEXT_DIRECTORY);
  const contextNames = await orNullWhenAbsent(() => readdir(contextDir));
  if (contextNames === null || contextNames.length === 0) return;
  const remaining = new Set(
    ((await orNullWhenAbsent(() => readdir(records))) ?? []).filter((entry) =>
      entry.endsWith('.json'),
    ),
  );
  for (const name of contextNames) {
    if (!name.endsWith('.json') || remaining.has(name)) continue;
    const contextFile = path.join(contextDir, name);
    let context: ReleaseMemoryPauseContext | null;
    try {
      context = await readPauseContextFileOrNull(contextFile);
    } catch (error) {
      if (error instanceof PauseContextReadError && error.reason === 'record-invalid') {
        /* Atomic writes prevent partial sidecars; a corrupt unmatched file is safe to sweep once absence of `<pid>.json` is re-checked. */
        if ((await lstatOrNull(path.join(records, name))) === null) {
          await rm(contextFile, { force: true });
        }
      }
      continue;
    }
    if (context === null) continue;
    /* Preserve sidecars whose writer is still alive (or unverifiable) to avoid racing between `writePauseContext` and `writePause`. */
    const status = await owner(context.pid, context.process);
    if (status !== 'gone') continue;
    if ((await lstatOrNull(path.join(records, name))) !== null) continue;
    await rm(contextFile, { force: true });
  }
}

/**
 * Start again the stands a release or run paused and never returned: each recorded pause whose
 * process is gone. A pause whose process runs is its own to settle, and one whose process cannot
 * be told is left with a line saying so, because starting a running run's stands would take its
 * memory.
 */
export async function recoverReleaseMemoryPause(input: {
  records: string;
  pm2?: Pm2Control;
  report: (line: string) => void;
  /** Whether a recorded process still runs; the process table by default. */
  owner?: (
    pid: number,
    instance: z.infer<typeof ProcessInstanceSchema>,
  ) => Promise<PausingProcess>;
  /** The time a return is judged against; the clock by default. */
  now?: () => number;
}): Promise<string[]> {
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
      control: input.pm2 ?? systemPm2,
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
        control: input.pm2 ?? systemPm2,
        report: input.report,
        now: (input.now ?? Date.now)(),
        settleMs: RETURN_SETTLE_MS,
      })),
    );
  }
  await sweepOrphanedPauseContexts(input.records, input.owner ?? pausingProcess);
  return started;
}
