import { readFileSync } from 'node:fs';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import { loadOnDemand } from '../packages/sdk/src/load-on-demand.ts';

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
  // tolerates: a host without `ps` answers null, which the caller reads as an unknown command line.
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
 * works identically on both platforms. `null` when `ps` cannot say: `process.argv` in a preload holds
 * no `test` and no flags, so it would read every run as a targeted one.
 */
export async function readProcessCmdline(options?: {
  platform?: NodeJS.Platform;
  pid?: number;
  readLinuxCmdline?: () => string;
  readPsArgs?: (pid: number) => Promise<string | null>;
}): Promise<readonly string[] | null> {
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
  if (argsLine === null) return null;
  return argsLine.trim().split(/\s+/u).filter(Boolean);
}

/**
 * Whether this node queues heavy runs: its settings say so, they do not, or they are there and cannot
 * be read, which says nothing about whether the node has a queue.
 */
type NodeRunQueueState = 'present' | 'absent' | { unreadable: string };

/*
 * load-on-demand: the preload evaluates this module again before every isolated test file, and only
 * a run of the whole suite asks for the node's queue. The reader brings four hundred modules, which
 * cost each of the sixteen hundred files a fifth of a second.
 */
const nodeQueue = async (): Promise<unknown> => {
  const { resolveNodeQueueState } = await loadOnDemand(
    () => import('../packages/sdk/release/src/node/run-policy.ts'),
  );
  return resolveNodeQueueState();
};

/**
 * The node's queue as its settings say it. Settings that cannot be read are an unknown queue, never
 * "no queue".
 */
export async function nodeRunQueueState(
  read: () => Promise<unknown> = nodeQueue,
): Promise<NodeRunQueueState> {
  try {
    return (await read()) === null ? 'absent' : 'present';
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The refusal a test run meets before it starts, or `null` to run. Only a node with a run queue
 * refuses, and only a run outside a place: a whole suite by name, and a run whose command line
 * could not be read, because it may be the whole suite. A node whose run policy cannot be read
 * refuses the same runs, by that name: whether it queues them is unknown.
 */
export function placeRefusal(input: {
  cmdline: readonly string[] | null;
  holdsAPlace: boolean;
  nodeQueue: NodeRunQueueState;
}): string | null {
  if (input.holdsAPlace || input.nodeQueue === 'absent') return null;
  if (typeof input.nodeQueue === 'object')
    return `test-run-policy-unreadable: the node's run policy cannot be read (${input.nodeQueue.unreadable}), so whether this node queues a whole \`bun test\` is unknown and it does not start outside a run place; repair the settings (\`devkit settings\` names what is wrong), or name the files you mean`;
  if (input.cmdline === null)
    return 'test-run-command-line-unknown: `ps` could not read this `bun test` command line, so whether it is the whole suite is unknown and it starts only with a run place; run it through `devkit-run --label <name> --kind test -- bun test …`';
  if (!asksForTheWholeSuite(input.cmdline)) return null;
  return 'test-suite-outside-the-queue: a whole `bun test` takes this node for minutes and starts only with a run place; run `bun run test`, or `devkit run --label <name> --kind test -- bun test …`, or name the files you mean';
}

/**
 * A whole `bun test` of this repository on a node with a run queue starts only inside a run place.
 *
 * The suite takes every core for minutes. Started beside the queue, it is the load nobody counted:
 * measured on a shared node, a gate in the queue failed on a native test's timeout while repetitions
 * and probes ran outside it. A file or a filter is a targeted run and is not refused, and its
 * policy is not read; a machine without a run policy has no queue to stand in, and one whose
 * policy cannot be read is refused by that name rather than taken for one without.
 */
export async function refuseTheWholeSuiteOutsideAPlace(): Promise<void> {
  const cmdline = await readProcessCmdline();
  if (cmdline !== null && !asksForTheWholeSuite(cmdline)) return;
  // load-on-demand: only a run of the whole suite gets here (`nodeQueueReaders`).
  const { heldNodeRun, parseHeldQueueRun } = await loadOnDemand(
    () => import('../packages/sdk/release/src/node/held-run.ts'),
  );
  /* Inside a run place, as `devkit run` itself decides it: the variable names the run, the cgroup proves it. */
  const holdsAPlace = heldNodeRun() !== null || parseHeldQueueRun() !== null;
  const refusal = placeRefusal({
    cmdline,
    holdsAPlace,
    nodeQueue: holdsAPlace ? 'absent' : await nodeRunQueueState(),
  });
  if (refusal === null) return;
  console.error(refusal);
  process.exit(75);
}
