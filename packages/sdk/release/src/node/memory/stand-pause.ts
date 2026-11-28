import { existsSync, readFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstanceSchema } from 'stitchkit/process';
import type { z } from 'zod';
import { requireExitZero, runFiniteCommand } from '../../../../src/command.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { runStageCommand } from '../../engine/command.ts';
import { pm2DaemonProbe, readPm2HostInventory } from '../../host-apps/pm2/inventory.ts';
import {
  RELEASE_MEMORY_FILE,
  type ReleaseMemory,
  ReleaseMemoryFileSchema,
  readSystemPm2Held,
} from '../policy/release-memory-contract.ts';
import {
  describeGoneStands,
  pausingProcess,
  type ReleaseMemoryPause,
  readReleaseMemoryPause,
  settleReturnedStands,
  standsPm2Holds,
  writePause,
} from './pause-records.ts';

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

/** Returns this process owes the stands it paused, settled by `restoreReleaseMemory` or `restore()`. */
const owed: (() => Promise<void>)[] = [];
let restoration: Promise<void> | undefined;

/**
 * Pause the declared stands that run now; returns both the paused stand names and an idempotent
 * `restore` callback bound to the same process-level return queue settled by `restoreReleaseMemory`.
 */
export async function pauseStandsForRun(input: {
  memory: ReleaseMemory;
  pm2?: Pm2Control;
  report: (line: string) => void;
  records: string;
}): Promise<{ paused: string[]; restore: () => Promise<void> }> {
  const control = input.pm2 ?? systemPm2;
  const paused = await control.online(input.memory.pausePm2.map((entry) => entry.name));
  if (paused.length === 0) return { paused: [], restore: async () => {} };
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('release-memory-owner-unobservable', { cause: own.cause });
  const record = path.join(input.records, `${process.pid}.json`);
  const mode = process.platform === 'linux' ? 0o2770 : 0o750;
  await mkdirExactMode(input.records, { mode, recursive: true });
  const pause: ReleaseMemoryPause = {
    schema: 'release-memory-pause/v1',
    pid: process.pid,
    process: own.instance,
    stands: paused,
    pausedAt: new Date().toISOString(),
  };
  await writePause(record, pause);
  let settled: Promise<void> | undefined;
  const runRestore = () => {
    if (settled) return settled;
    settled = (async () => {
      const { present, gone } = await standsPm2Holds(control, paused);
      if (present.length > 0) await control.start(present);
      await writePause(record, { ...pause, returnedAt: new Date().toISOString() });
      if (present.length > 0)
        input.report(`→ release memory: started ${present.join(', ')} again`);
      if (gone.length > 0) input.report(describeGoneStands(gone));
    })();
    return settled;
  };
  owed.push(runRestore);
  await control.stop(paused);
  for (const name of paused)
    input.report(
      `→ release memory: paused ${name} — ${input.memory.pausePm2.find((entry) => entry.name === name)?.reason ?? ''}`,
    );
  return {
    paused,
    restore: async () => {
      const index = owed.indexOf(runRestore);
      if (index !== -1) owed.splice(index, 1);
      await runRestore();
    },
  };
}

/**
 * Pause the declared stands that run now; they come back through `restoreReleaseMemory`.
 */
export async function pauseForRelease(input: {
  memory: ReleaseMemory;
  pm2?: Pm2Control;
  report: (line: string) => void;
  records: string;
}): Promise<string[]> {
  const session = await pauseStandsForRun(input);
  return session.paused;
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
    const pause = await readReleaseMemoryPause(record);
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
    /* A stand already running is left alone: PM2 restarts an app it is asked to start again. */
    const control = input.pm2 ?? systemPm2;
    const online = await control.online(pause.stands);
    const { present, gone } = await standsPm2Holds(
      control,
      pause.stands.filter((name) => !online.includes(name)),
    );
    const stopped = present;
    if (gone.length > 0) input.report(describeGoneStands(gone));
    try {
      if (stopped.length > 0) await control.start(stopped);
    } catch (cause) {
      throw new Error(
        `release-memory-return-failed: ${pause.stands.join(', ')} were paused by a release that ended without returning them, and starting them failed (${cause instanceof Error ? cause.message : String(cause)}); start them with pm2 and remove ${record}`,
        { cause },
      );
    }
    await rm(record, { force: true });
    input.report(
      stopped.length > 0
        ? `→ release memory: started ${stopped.join(', ')} again — the release that paused them at ${pause.pausedAt} ended without returning them`
        : `→ release memory: the stands a release paused at ${pause.pausedAt} already run again; its record is removed`,
    );
    started.push(...stopped);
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
        control: input.pm2 ?? systemPm2,
        report: input.report,
        now: (input.now ?? Date.now)(),
        settleMs: RETURN_SETTLE_MS,
      })),
    );
  }
  return started;
}

/** Start again everything this process paused; each return runs once. */
export async function restoreReleaseMemory(): Promise<void> {
  if (restoration) return restoration;
  restoration = Promise.resolve().then(async () => {
    for (;;) {
      const restore = owed.shift();
      if (!restore) return;
      await restore();
    }
  });
  try {
    await restoration;
  } finally {
    restoration = undefined;
  }
}
