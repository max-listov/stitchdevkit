import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { clearDeadHold, holderOf, releaseHold, takeHold } from './process-hold.ts';

/** The directory a run names when its compilers must share it; unset, a compiler starts at once. */
export const COMPILER_SLOTS_ENVIRONMENT = 'DEVKIT_COMPILER_SLOTS';
/** Optional JSONL log where each compiler slot acquisition records its wait and hold durations. */
export const COMPILER_SLOT_LOG_ENVIRONMENT = 'DEVKIT_COMPILER_SLOT_LOG';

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
 * The longest a compiler waits for a place. The slowest compilation in the run (a project build of
 * an installed consumer) takes under a minute, so a wait past this is a holder that never let go.
 */
export const COMPILER_SLOT_WAIT_LIMIT_MS = 300_000;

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

/**
 * Run `compile` holding one of the run's compiler places, when the run names them.
 *
 * Wrap the compiler's own process, never work that may start another compiler: a holder that waits
 * for a place it cannot get while holding one is how two of them wait for each other.
 */
export async function withCompilerSlot<T>(
  compile: () => Promise<T>,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<T> {
  const root = environment[COMPILER_SLOTS_ENVIRONMENT];
  const logFile = environment[COMPILER_SLOT_LOG_ENVIRONMENT];
  if (root === undefined || root === '') return compile();
  await mkdir(root, { recursive: true });
  const slots = Array.from({ length: COMPILER_SLOT_COUNT }, (_, index) =>
    path.join(root, `slot-${index}`),
  );
  const started = performance.now();
  for (;;) {
    for (const slot of slots) {
      if (!(await takeHold(slot))) continue;
      const acquired = performance.now();
      try {
        return await compile();
      } finally {
        const heldMs = Math.max(0, Math.round(performance.now() - acquired));
        const waitedMs = Math.max(0, Math.round(acquired - started));
        await releaseHold(slot);
        await recordCompilerSlotTiming(logFile, waitedMs, heldMs);
      }
    }
    let cleared = false;
    for (const slot of slots) if (await clearDeadHold(slot)) cleared = true;
    if (cleared) continue;
    if (performance.now() - started > COMPILER_SLOT_WAIT_LIMIT_MS) {
      const holders = await Promise.all(slots.map((slot) => holderOf(slot)));
      throw new Error(
        `compiler-slot-wait-expired: every one of the ${COMPILER_SLOT_COUNT} compiler places in ${root} was held for more than ${COMPILER_SLOT_WAIT_LIMIT_MS / 1000} s (holders ${holders.map((pid) => pid ?? 'unnamed').join(', ')})`,
      );
    }
    await Bun.sleep(100);
  }
}
