import { readFile } from 'node:fs/promises';
import os, { constants } from 'node:os';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  runFiniteCommand,
} from '../../src/command.ts';
import { statOrNull } from '../../src/fs-presence.ts';

/**
 * Memory one `bun test` worker is budgeted before a limit admits another.
 *
 * Measured on three consumers at four workers: the whole process tree peaked at
 * 391–500 MiB, so a worker costs roughly 100–125 MiB. The budget is three times
 * that, because the number is a ceiling a heavier suite must also fit under and a
 * worker that crosses a scope's `MemoryMax` without swap is killed, not slowed.
 */
const WORKER_MEMORY_BUDGET_MB = 384;

/** Workers when nothing bounds memory: past eight, a small suite waits on its slowest file. */
export const UNBOUNDED_WORKER_CAP = 8;

interface WorkerDecision {
  workers: number;
  reason: string;
}

/**
 * How many workers a test run gets, and why.
 *
 * The core count alone is the wrong answer on a release node: a command runs in a
 * scope with `MemoryMax`, and `os.cpus()` inside it still reports every core of the
 * machine. So memory bounds the count first, then cores, then the number of test
 * files — a worker with no file to run is only start-up cost.
 */
export function decideWorkers(input: {
  cores: number;
  memoryLimitMb: number | null;
  testFiles: number;
  requested?: number;
  workerBudgetMb?: number;
}): WorkerDecision {
  if (input.requested !== undefined) {
    if (!Number.isInteger(input.requested) || input.requested < 1)
      throw new Error(`test-workers-invalid: ${input.requested}`);
    return { workers: input.requested, reason: 'requested' };
  }
  const budget = input.workerBudgetMb ?? WORKER_MEMORY_BUDGET_MB;
  const byMemory =
    input.memoryLimitMb === null
      ? UNBOUNDED_WORKER_CAP
      : Math.max(1, Math.floor(input.memoryLimitMb / budget));
  const byFiles = Math.max(1, input.testFiles);
  const workers = Math.max(1, Math.min(input.cores, byMemory, byFiles));
  const memory =
    input.memoryLimitMb === null
      ? `no memory limit (cap ${UNBOUNDED_WORKER_CAP})`
      : `${input.memoryLimitMb} MiB / ${budget} per worker = ${byMemory}`;
  return {
    workers,
    reason: `${input.cores} cores, ${memory}, ${input.testFiles} test files`,
  };
}

/**
 * The tightest `memory.max` on this process's cgroup path, in MiB, or `null`.
 *
 * A limit may sit on the scope or on any slice above it, so every ancestor is
 * read and the smallest wins. No cgroup v2, an unreadable file or `max` all mean
 * the same thing here: nothing this run can see bounds it.
 */
export async function cgroupMemoryLimitMb(
  input: { procCgroup?: string; cgroupRoot?: string } = {},
): Promise<number | null> {
  const procCgroup = input.procCgroup ?? '/proc/self/cgroup';
  const cgroupRoot = input.cgroupRoot ?? '/sys/fs/cgroup';
  // tolerates: a cgroup table that cannot be read; no limit is visible, so none is applied (the documented meaning of "nothing this run can see bounds it").
  const membership = await readFile(procCgroup, 'utf8').catch(() => null);
  const unified = membership
    ?.split('\n')
    .find((line) => line.startsWith('0::'))
    ?.slice(3)
    .trim();
  if (!unified) return null;
  let tightest: number | null = null;
  let current = unified;
  for (;;) {
    // tolerates: a memory.max that cannot be read; it bounds nothing this run can see.
    const raw = await readFile(
      path.join(cgroupRoot, current, 'memory.max'),
      'utf8',
    ).catch(() => null);
    const bytes = raw === null ? Number.NaN : Number(raw.trim());
    if (Number.isFinite(bytes) && bytes > 0) {
      const mb = Math.floor(bytes / (1024 * 1024));
      tightest = tightest === null ? mb : Math.min(tightest, mb);
    }
    if (current === '/' || current === '') break;
    current = path.posix.dirname(current);
  }
  return tightest;
}

const TEST_FILE = /(\.test|_test_|\.spec|_spec_)\.(c|m)?(j|t)sx?$/u;

/** Test files `bun test` would find under the given roots, skipping dependencies and dot directories. */
export async function countTestFiles(roots: readonly string[]): Promise<number> {
  let count = 0;
  for (const root of roots) {
    const metadata = await statOrNull(root);
    if (!metadata) continue;
    if (metadata.isFile()) {
      if (TEST_FILE.test(root)) count += 1;
      continue;
    }
    for await (const file of new Bun.Glob('**/*').scan({ cwd: root, onlyFiles: true })) {
      if (/(^|\/)(node_modules|\.[^/]+)\//u.test(file)) continue;
      if (TEST_FILE.test(file)) count += 1;
    }
  }
  return count;
}

/**
 * `devkit-quality test [paths…] [--workers N] [-- bun test arguments]`.
 *
 * Always `--parallel=N`, even for one worker, so a file runs in the same kind of
 * isolated worker whatever the machine: a suite that passes on a large host and
 * fails on a small one because isolation changed with the count is a suite that
 * tests the host.
 */
export async function runTestCommand(argv: readonly string[]): Promise<number> {
  const separator = argv.indexOf('--');
  const own = separator < 0 ? [...argv] : argv.slice(0, separator);
  const passthrough = separator < 0 ? [] : argv.slice(separator + 1);
  let requested: number | undefined;
  const paths: string[] = [];
  for (let index = 0; index < own.length; index += 1) {
    const value = own[index];
    if (value === '--workers') {
      requested = Number(own[index + 1]);
      index += 1;
    } else if (value !== undefined) paths.push(value);
  }
  const decision = decideWorkers({
    cores: os.availableParallelism(),
    memoryLimitMb: await cgroupMemoryLimitMb(),
    testFiles: await countTestFiles(paths.length > 0 ? paths : [process.cwd()]),
    ...(requested === undefined ? {} : { requested }),
  });
  console.error(`→ tests: ${decision.workers} worker(s) — ${decision.reason}`);
  // The run keeps the operator's terminal and process group, so its output, colour and a
  // Ctrl-C reach it directly. No deadline applies; a SIGTERM or SIGHUP to this process stops
  // the test process (its leader alone: a group signal would reach this process too).
  const ending = new AbortController();
  const end = () => ending.abort(new Error('test-run-caller-terminated'));
  process.on('SIGTERM', end);
  process.on('SIGHUP', end);
  try {
    const result = await runFiniteCommand({
      argv: [
        process.execPath,
        'test',
        `--parallel=${decision.workers}`,
        ...paths,
        ...passthrough,
      ],
      environment: ambientEnvironmentWithoutInspector(),
      output: 'inherit',
      group: 'caller',
      signal: ending.signal,
    });
    return result.exitCode ?? signalExitStatus(result.signal);
  } finally {
    process.off('SIGTERM', end);
    process.off('SIGHUP', end);
  }
}

/** The status a shell reports for a command killed by `signal`: 128 plus the signal's number. */
function signalExitStatus(signal: string | null): number {
  for (const [name, number] of Object.entries(constants.signals))
    if (name === signal) return 128 + number;
  return 128;
}
