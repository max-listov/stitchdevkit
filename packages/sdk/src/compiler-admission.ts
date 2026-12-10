import { appendFile, lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sampleCompilerWeight } from './compiler-weight.ts';
import { clearDeadHold, holderOf, releaseHold, takeHold } from './process-hold.ts';

/**
 * The directory a run names when the compilers of all its processes must share its places; unset,
 * the compilers of one process share as many places among themselves.
 */
export const COMPILER_SLOTS_ENVIRONMENT = 'DEVKIT_COMPILER_SLOTS';
/** Optional JSONL log where each compiler slot acquisition records its wait and hold durations. */
export const COMPILER_SLOT_LOG_ENVIRONMENT = 'DEVKIT_COMPILER_SLOT_LOG';
/**
 * How many places the named directory has, when the run that named it decided fewer than
 * `COMPILER_SLOT_COUNT` fit its memory (`release/src/node/run-compiler-places.ts`).
 */
export const COMPILER_SLOT_COUNT_ENVIRONMENT = 'DEVKIT_COMPILER_SLOT_COUNT';
/** Optional JSONL log where each hold records the peak memory of what it started (`compiler-weight.ts`). */
export const COMPILER_WEIGHT_LOG_ENVIRONMENT = 'DEVKIT_COMPILER_WEIGHT_LOG';

/**
 * How many compilers one run may hold at once.
 *
 * Measured, not chosen: a whole gate run's test stage was killed at its 7168 MiB scope limit with
 * four compilers in it at 1.13 to 1.34 GiB each (4.8 GiB) beside ten test workers of 0.1 to
 * 0.2 GiB. Each test that compiles started its own compiler, so whether a run fitted was decided
 * by which of them happened to meet. Three compilers are about 4 GiB, which the scope holds with
 * its workers, and that holds only while every compilation in a place stays near the library
 * emit's 1.2 to 1.5 GiB: a build of four projects in one process (2.3 GiB) took a place and a run
 * past the limit again. A compilation larger than that is split into processes, each in a place,
 * and a compiler a fixture's command line starts takes a place too
 * (`test/fixtures/compiler-slot-command.ts`). Two places held the run within memory as well, but
 * the compiling files are the longest of the suite and start first, and queueing them behind two
 * places took the test stage from 309 s to 410 s and the release past its time budget.
 */
export const COMPILER_SLOT_COUNT = 3;

/**
 * The longest the places of a run may stand still while a compiler waits for one. The slowest
 * compilation in the run (a project build of an installed consumer) takes under a minute, so places
 * that no compiler took or gave back for this long hold a holder that never let go. It is counted
 * from the last time a place changed hands, not from the start of the wait: a run that queues many
 * compilations behind one place waits as long as its queue is, and the run's own deadline bounds that.
 */
export const COMPILER_SLOT_WAIT_LIMIT_MS = 300_000;

/** Which hold is in a place now: a hold is a directory renamed into place, so a new one is a new inode. */
async function placeHoldIdentity(slot: string): Promise<string> {
  // tolerates: a place nobody holds has no directory, which is an identity of its own.
  const stat = await lstat(slot, { bigint: true }).catch(() => null);
  return stat === null ? 'free' : `${stat.ino}:${stat.ctimeNs}`;
}

export interface CompilerSlotSummary {
  calls: number;
  waitedSeconds: number;
  heldSeconds: number;
  maxWaitSeconds: number;
}

/** Read the JSONL wait/hold records written by `withCompilerSlot`; null when absent or empty. */
export async function summarizeCompilerSlotLog(
  logFile: string,
): Promise<CompilerSlotSummary | null> {
  // tolerates: a run with no compiler slot activity writes no log file.
  const text = await readFile(logFile, 'utf8').catch(() => null);
  if (!text) return null;
  let calls = 0;
  let waitedMs = 0;
  let heldMs = 0;
  let maxWaitMs = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry: unknown = JSON.parse(trimmed);
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('waitedMs' in entry) ||
        !('heldMs' in entry) ||
        typeof entry.waitedMs !== 'number' ||
        typeof entry.heldMs !== 'number'
      )
        continue;
      calls += 1;
      waitedMs += entry.waitedMs;
      heldMs += entry.heldMs;
      if (entry.waitedMs > maxWaitMs) maxWaitMs = entry.waitedMs;
    } catch {
      // tolerates: a partial line from an interrupted worker does not invalidate completed rows.
    }
  }
  if (calls === 0) return null;
  return {
    calls,
    waitedSeconds: waitedMs / 1000,
    heldSeconds: heldMs / 1000,
    maxWaitSeconds: maxWaitMs / 1000,
  };
}

async function recordCompilerSlotTiming(
  logFile: string | undefined,
  waitedMs: number,
  heldMs: number,
): Promise<void> {
  if (!logFile) return;
  // tolerates: compiler slot telemetry is advisory and never aborts a compilation.
  await appendFile(
    logFile,
    `${JSON.stringify({ waitedMs, heldMs, pid: process.pid })}\n`,
  ).catch(() => {});
}

/** The places of the named directory: as many as its run decided, never more than `COMPILER_SLOT_COUNT`. */
export function compilerSlotCount(
  environment: Readonly<Record<string, string | undefined>>,
): number {
  const named = environment[COMPILER_SLOT_COUNT_ENVIRONMENT]?.trim() ?? '';
  return /^[1-9]\d*$/u.test(named)
    ? Math.min(COMPILER_SLOT_COUNT, Number(named))
    : COMPILER_SLOT_COUNT;
}

/*
 * The places of this process, for a run that names none. Measured: a test that type-checks an
 * installed consumer in four projects started four compilers at once (1.76 to 1.94 GiB each,
 * 7.7 GiB together), because only the gate named the places and the same file under `devkit-run`
 * or a bare `bun test` took them all at once.
 */
let processPlacesHeld = 0;
const processPlaceWaiters: Array<() => void> = [];

async function withProcessPlace<T>(compile: () => Promise<T>): Promise<T> {
  if (processPlacesHeld < COMPILER_SLOT_COUNT) processPlacesHeld += 1;
  else await new Promise<void>((resolve) => processPlaceWaiters.push(resolve));
  try {
    return await compile();
  } finally {
    /* A waiting compiler is handed the place; otherwise it is given back. */
    const next = processPlaceWaiters.shift();
    if (next === undefined) processPlacesHeld -= 1;
    else next();
  }
}

/** The places a run named, as directories: none when it names no directory. */
function namedPlaces(
  environment: Readonly<Record<string, string | undefined>>,
): { root: string; count: number; slots: string[] } | null {
  const root = environment[COMPILER_SLOTS_ENVIRONMENT];
  if (root === undefined || root === '') return null;
  const count = compilerSlotCount(environment);
  return {
    root,
    count,
    slots: Array.from({ length: count }, (_, index) => path.join(root, `slot-${index}`)),
  };
}

/**
 * A watch on the compiler places of the run: each call answers how long, in ms, since one last
 * changed hands as far as the calls have seen, or `null` when the run names no places. Work that
 * waits behind a compiler of the same run (a cache key another process compiles) bounds its wait by
 * this rather than by its own clock, so a run with a long queue of compilations is not refused.
 */
export function watchCompilerPlaces(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): () => Promise<number | null> {
  const places = namedPlaces(environment);
  let moved = performance.now();
  let seen = '';
  return async () => {
    if (places === null) return null;
    const identity = (await Promise.all(places.slots.map(placeHoldIdentity))).join(' ');
    if (identity !== seen) {
      seen = identity;
      moved = performance.now();
    }
    return performance.now() - moved;
  };
}

/**
 * Run `compile` holding one of the run's compiler places, or one of this process's when the run
 * names none.
 *
 * Wrap the compiler's own process, never work that may start another compiler: a holder that waits
 * for a place it cannot get while holding one is how two of them wait for each other.
 */
export async function withCompilerSlot<T>(
  compile: () => Promise<T>,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  options: { stillLimitMs?: number } = {},
): Promise<T> {
  const stillLimitMs = options.stillLimitMs ?? COMPILER_SLOT_WAIT_LIMIT_MS;
  const places = namedPlaces(environment);
  const logFile = environment[COMPILER_SLOT_LOG_ENVIRONMENT];
  if (places === null) return withProcessPlace(compile);
  const { root, count, slots } = places;
  const weightLog = environment[COMPILER_WEIGHT_LOG_ENVIRONMENT];
  await mkdir(root, { recursive: true });
  const stillFor = watchCompilerPlaces(environment);
  const started = performance.now();
  for (;;) {
    for (const slot of slots) {
      if (!(await takeHold(slot))) continue;
      const acquired = performance.now();
      const weight = weightLog ? await sampleCompilerWeight(weightLog) : null;
      try {
        return await compile();
      } finally {
        const heldMs = Math.max(0, Math.round(performance.now() - acquired));
        const waitedMs = Math.max(0, Math.round(acquired - started));
        await weight?.finish();
        await releaseHold(slot);
        await recordCompilerSlotTiming(logFile, waitedMs, heldMs);
      }
    }
    let cleared = false;
    for (const slot of slots) if (await clearDeadHold(slot)) cleared = true;
    if (cleared) continue;
    if (((await stillFor()) ?? 0) > stillLimitMs) {
      const holders = await Promise.all(slots.map((slot) => holderOf(slot)));
      throw new Error(
        `compiler-slot-wait-expired: none of the ${count} compiler places in ${root} changed hands for more than ${stillLimitMs / 1000} s (holders ${holders.map((pid) => pid ?? 'unnamed').join(', ')})`,
      );
    }
    await Bun.sleep(100);
  }
}
