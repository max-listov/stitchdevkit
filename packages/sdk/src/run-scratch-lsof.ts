import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from './command.ts';
import { overranCommandBound } from './command-error.ts';
import { presenceOfSync } from './fs-presence.ts';
import type { RootedProcesses } from './run-scratch-processes.ts';

/*
 * Which processes live inside a directory, asked of `lsof`: what macOS has instead of `/proc`.
 */

export type LsofResult = { code: number; stdout: string; stderr?: string };

/**
 * The working directory and executable of every process; which of them lie under the directory is
 * decided here, by path. The cost is one listing of the process table whatever the directory
 * holds: 0.93 s beside a scratch of 55 550 entries, which a walk of the directory took 6.05 s to
 * answer.
 */
export const LSOF_ROOTED_ARGUMENTS = ['-n', '-d', 'cwd,txt', '-F', 'pn'];

/** The spellings of a directory a listing can name its files by: as given, and as the kernel has it. */
function rootSpellings(root: string, canonical: string | null): string[] {
  return [...new Set([path.resolve(root), ...(canonical === null ? [] : [canonical])])];
}

function insideAny(name: string, roots: readonly string[]): boolean {
  return roots.some((root) => name === root || name.startsWith(`${root}/`));
}

/**
 * Why the lookup cannot run without `lsof`. The command was looked for on PATH and is not there,
 * and that is all this process knows: a node started with a narrow PATH lacks a tool its platform
 * has, so the PATH searched is part of the answer.
 */
function lsofNotFound(): string {
  return `this platform has no /proc and no lsof on PATH (${Bun.env.PATH ?? 'PATH unset'}), so which processes live inside the directory cannot be read`;
}

/**
 * How long the native lookup is allowed to take before it is abandoned.
 *
 * The listing of the process table is measured under a second; the bound stands for a machine
 * whose table is large or whose disk answers slowly, where a short one would answer "cannot tell"
 * on exactly the runs this exists for, and a mechanism that always declines is not a mechanism.
 * The cost of the larger bound is latency in a teardown; the cost of a short one is either an
 * under-report or a permanent refusal.
 */
const ROOTED_LOOKUP_TIMEOUT_MS = 45_000;
/**
 * Room for the listing: the working directory and the executable of every process — on macOS
 * `txt` also names every library a process loaded, so the listing grows with the process table.
 */
const ROOTED_LOOKUP_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * The same question asked of `lsof`, which is what macOS has instead of `/proc`.
 *
 * `-d cwd,txt` lists the working directory and executable of every process, and a process is
 * kept when one of them lies under the directory — the run's own processes, the case the Linux
 * path finds. A process that merely holds a file there (a `tail -f`, an editor, an indexer) is
 * not one the run started, and the answer is a list of what to kill. What it does not find
 * is a process that names the directory only in its environment: that is a narrower answer
 * than `/proc` gives, and narrower is the honest direction — it can miss a stranger, never
 * invent one. `lsof` exits 1 when it lists nothing. Exit 1 without diagnostics is an
 * empty answer; other exits or warnings make the lookup unknown, even when part of a
 * listing was written. Warnings must remain enabled: suppressing them would turn a
 * refused listing into an empty successful answer.
 */
export async function processesFromLsof(
  root: string,
  own: Set<number>,
  run: (command: string, args: string[], signal?: AbortSignal) => Promise<LsofResult>,
  lsof: string | null,
  signal?: AbortSignal,
): Promise<RootedProcesses> {
  signal?.throwIfAborted();
  if (!lsof) {
    return {
      known: false,
      reason: lsofNotFound(),
    };
  }
  const result = await run(lsof, LSOF_ROOTED_ARGUMENTS, signal).catch(
    (error: unknown) => {
      if (signal?.aborted) throw error;
      return {
        code: -1,
        stdout: '',
        failure: error instanceof Error ? error.message : String(error),
      };
    },
  );
  if ('failure' in result) {
    return { known: false, reason: `lsof could not be run: ${result.failure}` };
  }
  return pidsFromLsof(
    result,
    own,
    // tolerates: a directory that is gone or cannot be resolved; the spelling as given still matches.
    rootSpellings(root, await realpath(root).catch(() => null)),
  );
}

/**
 * The processes of an `lsof -F pn` listing whose working directory or executable is under one of
 * `roots`, or why the answer is not complete. The listing names a process (`p`) and then its files
 * (`n`); a process counts only by a file of its own.
 */
function pidsFromLsof(
  result: LsofResult,
  own: Set<number>,
  roots: readonly string[],
): RootedProcesses {
  if (![0, 1].includes(result.code) || result.stderr?.trim()) {
    return {
      known: false,
      reason: `lsof could not completely inspect the directory (exit ${result.code})${result.stderr?.trim() ? `: ${result.stderr.trim()}` : ''}`,
    };
  }
  const pids = new Set<number>();
  let current: number | null = null;
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('p')) {
      const pid = Number(line.slice(1));
      current = Number.isInteger(pid) && pid > 0 ? pid : null;
    } else if (line.startsWith('n') && current !== null && !own.has(current)) {
      if (insideAny(line.slice(1), roots)) pids.add(current);
    }
  }
  return { known: true, pids: [...pids], unchecked: [] };
}

/**
 * The same `lsof` question asked synchronously, for a handler that cannot await: Bun runs the
 * lookup to its end in the same breath. A lookup that cannot run or does not finish in time
 * answers "cannot tell", never "nothing".
 */
export function processesFromLsofSync(
  root: string,
  own: Set<number>,
  runSync: (command: string, args: string[]) => LsofResult,
  lsof: string | null,
): RootedProcesses {
  if (!lsof)
    return {
      known: false,
      reason: lsofNotFound(),
    };
  let result: LsofResult;
  try {
    result = runSync(lsof, LSOF_ROOTED_ARGUMENTS);
  } catch (error) {
    return {
      known: false,
      reason: `lsof could not be run: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  /* A directory that is gone or cannot be resolved still matches by the spelling it was given. */
  const canonical = presenceOfSync(() => realpathSync(root));
  return pidsFromLsof(
    result,
    own,
    rootSpellings(root, canonical.status === 'ok' ? canonical.value : null),
  );
}

export function lsofSync(command: string, args: string[]): LsofResult {
  const result = Bun.spawnSync([command, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: ROOTED_LOOKUP_TIMEOUT_MS,
    maxBuffer: ROOTED_LOOKUP_MAX_OUTPUT_BYTES,
  });
  if (result.exitCode === null)
    throw new Error(
      `the process lookup did not finish within ${ROOTED_LOOKUP_TIMEOUT_MS}ms or died of a signal`,
    );
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

/**
 * The lookup as a bounded command. A lookup that runs out of time has written part of its answer,
 * and a partial answer is the dangerous shape: it reads as "these are the processes" while the
 * ones it had not reached yet are missing. The runner refuses at its deadline instead of returning
 * what it had.
 */
export async function runLsof(
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<LsofResult> {
  try {
    const result = await runFiniteCommand({
      argv: [command, ...args],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: ROOTED_LOOKUP_MAX_OUTPUT_BYTES } },
      timeoutMs: ROOTED_LOOKUP_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    if (result.exitCode === null)
      throw new Error(`the process lookup died of ${result.signal}`);
    return {
      code: result.exitCode,
      stdout: commandText(result, 'stdout', { trim: false }),
      stderr: commandText(result, 'stderr', { trim: false }),
    };
  } catch (cause) {
    if (overranCommandBound(cause, 'timeout'))
      throw new Error(
        `the process lookup did not finish within ${ROOTED_LOOKUP_TIMEOUT_MS}ms`,
        { cause },
      );
    throw cause;
  }
}
