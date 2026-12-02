import { readFileSync } from 'node:fs';
import {
  heldNodeRun,
  parseHeldQueueRun,
} from '../packages/sdk/release/src/node/held-run.ts';
import { readNodeRunPolicy } from '../packages/sdk/release/src/node/run-policy.ts';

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

/**
 * A whole `bun test` of this repository on a node with a run queue starts only inside a run place.
 *
 * The suite takes every core for minutes. Started beside the queue, it is the load nobody counted:
 * measured on a shared node, a gate in the queue failed on a native test's timeout while repetitions
 * and probes ran outside it. A file or a filter is a targeted run and is not refused; a machine
 * without a run policy has no queue to stand in.
 */
export async function refuseTheWholeSuiteOutsideAPlace(): Promise<void> {
  const cmdline = readFileSync('/proc/self/cmdline', 'utf8').split('\0');
  if (!asksForTheWholeSuite(cmdline)) return;
  /* Inside a run place, as `devkit-run` itself decides it: the variable names the run, the cgroup proves it. */
  if (heldNodeRun() !== null || parseHeldQueueRun() !== null) return;
  // tolerates: an unreadable run policy is refused by name by the run that reads it next.
  const node = await readNodeRunPolicy().catch(() => null);
  if (node === null) return;
  console.error(
    'test-suite-outside-the-queue: a whole `bun test` takes this node for minutes and starts only with a run place; run `bun run test`, or `devkit-run --label <name> --kind test -- bun test …`, or name the files you mean',
  );
  process.exit(75);
}
