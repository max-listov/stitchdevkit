import { readFileSync } from 'node:fs';
import {
  heldNodeRun,
  parseHeldQueueRun,
} from '../packages/sdk/release/src/node/held-run.ts';
import { readNodeRunPolicy } from '../packages/sdk/release/src/node/run-policy.ts';
import { readNodeRunQueuePolicy } from '../packages/sdk/release/src/node/run-queue-policy.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/index.ts';

/** `bun test` flags that take their value as the next word. */
const VALUE_FLAGS = new Set([
  '--preload',
  '--timeout',
  '-t',
  '--test-name-pattern',
  '--rerun-each',
  '--max-concurrency',
  '--seed',
  '--coverage-reporter',
  '--coverage-dir',
  '--reporter',
  '--reporter-outfile',
  '--bail',
]);

/**
 * Whether `bun test` was asked for everything: no file, directory or filter after `test`.
 * A worker of `--parallel` is not asked: the process that started it already was.
 */
export function asksForTheWholeSuite(cmdline: readonly string[]): boolean {
  const test = cmdline.indexOf('test');
  if (test === -1 || cmdline.includes('--test-worker')) return false;
  const words = cmdline.slice(test + 1).filter(Boolean);
  for (let index = 0; index < words.length; index++) {
    const word = words[index] ?? '';
    if (VALUE_FLAGS.has(word)) index++;
    else if (!word.startsWith('-')) return false;
  }
  return true;
}

const PS_TIMEOUT_MS = 5_000;
const PS_OUTPUT_MAX_BYTES = 64 * 1024;

async function readNonLinuxProcessArgs(pid: number): Promise<string | null> {
  // tolerates: restricted sandboxes or platforms without `ps` fall back to `process.argv`.
  const outcome = await runFiniteCommand({
    argv: ['ps', '-ww', '-p', String(pid), '-o', 'args='],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_OUTPUT_MAX_BYTES } },
    timeoutMs: PS_TIMEOUT_MS,
  }).catch(() => null);
  if (outcome === null || outcome.exitCode !== 0) return null;
  const text = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  return text === '' ? null : text;
}

/**
 * Read the current process command line without assuming Linux `/proc`.
 *
 * On Linux `/proc/self/cmdline` preserves exact NUL-delimited argv (including `bun test` flags that
 * Bun omits from `process.argv` inside a test preload). On macOS and other non-Linux POSIX hosts,
 * `ps -ww -p <pid> -o args=` recovers the real `bun test ...` invocation so whole-suite detection
 * works identically on both platforms.
 */
export async function readProcessCmdline(options?: {
  platform?: NodeJS.Platform;
  pid?: number;
  argv?: readonly string[];
  readLinuxCmdline?: () => string;
  readPsArgs?: (pid: number) => Promise<string | null>;
}): Promise<readonly string[]> {
  const platform = options?.platform ?? process.platform;
  if (platform === 'linux') {
    const raw = (
      options?.readLinuxCmdline ?? (() => readFileSync('/proc/self/cmdline', 'utf8'))
    )();
    return raw.split('\0');
  }
  const pid = options?.pid ?? process.pid;
  const readPs = options?.readPsArgs ?? readNonLinuxProcessArgs;
  const argsLine = await readPs(pid);
  if (argsLine !== null) return argsLine.trim().split(/\s+/u).filter(Boolean);
  return options?.argv ?? process.argv;
}

/**
 * A whole `bun test` of this repository on a node with a run queue starts only inside a run place.
 *
 * The suite takes every core for minutes. Started beside the queue, it is the load nobody counted:
 * measured on a shared node, a gate in the queue failed on a native test's timeout while repetitions
 * and probes ran outside it. A file or a filter is a targeted run and is not refused; a machine
 * without a run policy has no queue to stand in.
 */
export async function refuseTheWholeSuiteOutsideAPlace(): Promise<void> {
  const cmdline = await readProcessCmdline();
  if (!asksForTheWholeSuite(cmdline)) return;
  /* Inside a run place, as `devkit-run` itself decides it: the variable names the run, the cgroup proves it. */
  if (heldNodeRun() !== null || parseHeldQueueRun() !== null) return;
  // tolerates: an unreadable run policy is refused by name by the run that reads it next.
  const node =
    (await readNodeRunPolicy().catch(() => null)) ??
    (await readNodeRunQueuePolicy().catch(() => null));
  if (node === null) return;
  console.error(
    'test-suite-outside-the-queue: a whole `bun test` takes this node for minutes and starts only with a run place; run `bun run test`, or `devkit-run --label <name> --kind test -- bun test …`, or name the files you mean',
  );
  process.exit(75);
}
