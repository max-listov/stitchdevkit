import { expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_NEEDS_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NodeRunDescribeResultSchema } from '../src/node/run-describe-cli.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { renderNodeQueue, runNodeRunQueueCli } from '../src/node/run-queue-cli.ts';
import { type NodeQueueWaiter, readNodeQueue } from '../src/run/node-queue.ts';
import { readNodeRunHistory } from '../src/run/run-history.ts';
import { renameRunTask } from '../src/run/run-origin.ts';
import { isRunNamed } from '../src/run/run-raise-command.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * Runs of one label stood in the line as equal rows: who and for which task was said, and what each of
 * them checks only once it had started. A run that names its steps says them while it waits.
 */

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

/** A node of one place, real `devkit run` processes and the queue they stand in. */
async function oneNode() {
  const root = await tempRoot('devkit-waiting-steps-');
  const queueRoot = await stageRunQueue(root, 1);
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: root });
  const environment = {
    ...Bun.env,
    [NODE_ROOT_ENVIRONMENT]: root,
    [NODE_RUN_ENVIRONMENT]: undefined,
    [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
    [NODE_RUN_NEEDS_ENVIRONMENT]: undefined,
    [RUN_PROGRESS_ENVIRONMENT]: undefined,
  };
  const start = (label: string, options: readonly string[]) =>
    spawnUnderTest(
      [
        ...[process.execPath, '--no-env-file', RUN_PLACE_CLI, '--label', label],
        ...['--project', 'example', '--kind', 'test', ...options],
      ],
      { cwd: root, env: environment, stdout: 'ignore', stderr: 'ignore' },
    );
  const queue = async () => {
    const read = await readNodeQueue({ profileFile });
    if (read.status !== 'ok') throw new Error(`the queue is ${read.status}`);
    return read;
  };
  const describe = async (args: readonly string[]) => {
    const lines: string[] = [];
    const write = (line: string) => lines.push(line);
    const exitCode = await runNodeRunQueueCli({
      args: ['describe', ...args],
      profileFile,
      write,
      writeError: write,
    });
    return { exitCode, said: lines.join('\n') };
  };
  /** What is left beside the queue of the runs that were in it. */
  const left = async (kind: string) =>
    (await readdir(path.join(queueRoot, 'run-places'))).filter((name) =>
      name.startsWith(`${kind}-`),
    );
  return { queueRoot, root, profileFile, start, queue, describe, left };
}

const says = (lines: number) => ['--', 'sh', '-c', 'echo "done 1"; '.repeat(lines)];
const counted = ['--progress-match', '^done '];

test('a waiting run shows the steps it named, and leaves nothing of them behind', async () => {
  const { root, start, queue, left } = await oneNode();
  const planOf = async (names: readonly string[]) => {
    const file = path.join(root, `plan-${names.length}.json`);
    const steps = names.map((name) => ({ name, argv: ['true'] }));
    await writeFile(file, JSON.stringify({ schema: 'run-step-plan/v1', steps }));
    return file;
  };
  const long = Array.from({ length: 70 }, (_, index) => `s${index + 1}`);
  const holder = start('holder', ['--', 'sleep', '600']);
  const waiting: ReturnType<typeof start>[] = [];
  try {
    await until(async () => (await queue()).holders.length === 1, 30_000);
    waiting.push(
      start('named', [...counted, '--progress-steps', 'document, queue', ...says(2)]),
      start('planned', ['--plan', await planOf(['types', 'units'])]),
      start('long', ['--plan', await planOf(long)]),
      start('total', [...counted, '--progress-total', '3', ...says(3)]),
      start('plain', ['--', 'true']),
    );
    const read = await untilRead(
      queue,
      ({ waiters }) => waiters.length === waiting.length,
      30_000,
    );
    const stepsOf = ({ label, steps }: NodeQueueWaiter) => [label, steps];
    expect(Object.fromEntries(read.waiters.map(stepsOf))).toEqual({
      named: ['document', 'queue'],
      planned: ['types', 'units'],
      long: long.slice(0, 64),
      /* Parts of a count are no names, and an absent field is not an empty list. */
      total: undefined,
      plain: undefined,
    });
    expect(read.waiters.filter((waiter) => 'steps' in waiter)).toHaveLength(3);
    expect(read.waiters.flatMap(({ moreSteps }) => moreSteps ?? [])).toEqual([6]);
    const lines = renderNodeQueue(read);
    const line = (label: string) => lines.find((one) => one.includes(` ${label} (`));
    expect(line('named')).toMatch(/named \(example\), PID \d+: document, queue, since /u);
    expect(line('plain')).toMatch(/plain \(example\), PID \d+, since /u);
    expect(line('long')).toContain(
      ': s1, s2, s3, s4, s5, s6, s7, s8 and 62 more, since ',
    );

    await stopProcessGroup(holder);
    for (const run of waiting) expect(await run.exited).toBe(0);
    expect(await left('description')).toEqual([]);
  } finally {
    await stopProcessGroup(holder);
    for (const run of waiting) await stopProcessGroup(run);
  }
});

/*
 * One waiting build serves every request that comes before it starts. Its row named the first of them,
 * and a later one could only stand in the line with a build of its own.
 */
test('a waiting run is said anew without losing its place, and starts with what was said last', async () => {
  const { queueRoot, root, profileFile, start, queue, describe, left } = await oneNode();
  const gate = path.join(root, 'go');
  const holder = start('holder', ['--', 'sleep', '600']);
  const runs: ReturnType<typeof start>[] = [];
  try {
    await until(async () => (await queue()).holders.length === 1, 30_000);
    const wait = ['--', 'sh', '-c', `until [ -e ${gate} ]; do sleep 0.05; done`];
    const build = start('build', [
      ...['--steps', 'types, units', '--task', 'one.md', '--task', 'two.md'],
      ...wait,
    ]);
    runs.push(build);
    await until(async () => (await queue()).waiters.length === 1, 30_000);
    const check = start('check', [
      ...counted,
      ...['--progress-steps', 'first,second', ...says(3)],
    ]);
    const total = start('total', [...counted, '--progress-total', '1', ...says(1)]);
    runs.push(check, total);
    const before = await untilRead(queue, ({ waiters }) => waiters.length === 3, 30_000);
    const rowOf = (read: typeof before, label: string) => {
      const row = read.waiters.find((one) => one.label === label);
      if (row === undefined) throw new Error(`${label} does not wait`);
      return row;
    };
    const first = rowOf(before, 'build');
    expect(first).toMatchObject({
      position: 1,
      task: 'one.md',
      moreTasks: ['two.md'],
      steps: ['types', 'units'],
    });
    expect(renderNodeQueue(before).join('\n')).toMatch(
      /build \(example\), PID \d+: types, units, for one\.md, two\.md, since /u,
    );

    const added = await describe([
      ...['--run', String(first.pid), '--steps', 'types,units,screens', '--json'],
      ...['--task', 'zero.md', '--task', 'one.md', '--task', 'one.md'],
    ]);
    expect(added.exitCode).toBe(0);
    expect(NodeRunDescribeResultSchema.parse(JSON.parse(added.said))).toEqual({
      schema: 'node-run-describe/v1',
      waitId: first.waitId,
      label: 'build',
      tasks: ['zero.md', 'one.md'],
      steps: ['types', 'units', 'screens'],
    });
    await describe(['--run', String(check.pid), '--steps', 'first,second,third']);
    const after = await queue();
    const second = rowOf(after, 'build');
    /* Its place, its time and its budget are what they were: only the words are other ones. */
    expect({ ...second, expectedWaitMs: null }).toEqual({
      ...first,
      expectedWaitMs: null,
      task: 'zero.md',
      moreTasks: ['one.md'],
      steps: ['types', 'units', 'screens'],
    });
    /* What it leaves out stays. */
    await describe(['--run', first.waitId, '--task', 'last.md']);
    expect(rowOf(await queue(), 'build')).toMatchObject({
      task: 'last.md',
      steps: ['types', 'units', 'screens'],
    });
    await expect(
      describe(['--run', String(total.pid), '--steps', 'other']),
    ).rejects.toThrow('run-describe-steps-fixed');
    const absent = await describe(['--run', '1', '--task', 'x']);
    expect(absent.exitCode).toBe(3);
    expect(absent.said).toStartWith('run-describe-target-not-found: ');
    await expect(describe(['--run', first.waitId])).rejects.toThrow('--task, --steps');

    /* One run for a hundred tasks: a row stays short, and what a program reads has every one. */
    const others = Array.from({ length: 99 }, (_, index) => `more-${index}.md`);
    await describe([
      ...['--run', first.waitId],
      ...['last.md', ...others].flatMap((task) => ['--task', task]),
    ]);
    expect(renderNodeQueue(await queue()).join('\n')).toContain(
      ', for last.md, more-0.md, more-1.md, more-2.md and 96 more, since ',
    );
    await stopProcessGroup(holder);
    const running = await untilRead(
      queue,
      ({ holders, waiters }) =>
        holders.some(({ label, steps }) => label === 'build' && steps !== undefined) &&
        waiters.length === 2,
      60_000,
    );
    expect(running.holders).toEqual([
      expect.objectContaining({
        label: 'build',
        task: 'last.md',
        moreTasks: others,
        steps: ['types', 'units', 'screens'],
      }),
    ]);
    /* The row says one description whole, also while the origin still has the first task of before. */
    const [own] = running.holders;
    if (own === undefined) throw new Error('no holder');
    await renameRunTask(queueRoot, own.id, 'one.md');
    expect((await queue()).holders[0]?.task).toBe('last.md');
    await renameRunTask(queueRoot, own.id, 'last.md');
    /* A request that comes now needs a run of its own, and is told so. */
    const late = await describe(['--run', String(build.pid), '--task', 'late.md']);
    expect(late.exitCode).toBe(3);
    expect(late.said).toStartWith('run-describe-started: ');
    await writeFile(gate, '');
    for (const run of runs) expect(await run.exited).toBe(0);
    const kept = (await readNodeRunHistory({ profileFile })).flatMap(
      ({ runs: of }) => of,
    );
    expect(kept.find(({ label }) => label === 'build')).toMatchObject({
      task: 'last.md',
      moreTasks: others,
    });
    /* It counts against the names it has now, not the two it was started with. */
    expect(
      kept.find(({ label }) => label === 'check')?.steps.map(({ name }) => name),
    ).toEqual(['first', 'second', 'third']);
    expect(await left('description')).toEqual([]);
    expect(await left('origin')).toEqual([]);
  } finally {
    await stopProcessGroup(holder);
    for (const run of runs) await stopProcessGroup(run);
  }
});

test('a process id is never read as the start of an id in the line', () => {
  const run = { pid: 4242, waitId: '12345678-0000-4000-8000-000000000001' };
  expect(isRunNamed(run, '4242')).toBe(true);
  expect(isRunNamed(run, '1')).toBe(false);
  expect(isRunNamed(run, '1234567')).toBe(false);
  expect(isRunNamed(run, '12345678')).toBe(true);
  expect(isRunNamed(run, run.waitId)).toBe(true);
});

test('the parts of a run are named once, by whoever knows them', () => {
  const run = (...options: string[]) =>
    parseRunArguments(['--label', 'a', '--kind', 'build', ...options, '--', 'true']);
  expect(run('--task', 'one').task).toBe('one');
  expect(run('--task', 'one', '--task', 'two', '--task', 'one').task).toEqual([
    'one',
    'two',
  ]);
  const hundred = Array.from({ length: 100 }, (_, index) => `task-${index}.md`);
  expect(run(...hundred.flatMap((task) => ['--task', task])).task).toEqual(hundred);
  expect(run('--steps', 'types, units').steps).toEqual(['types', 'units']);
  for (const [options, reason] of [
    [['--steps', 'types,types'], 'different names'],
    [['--steps', 'types,'], 'different names'],
    [['--steps', 'a', '--observe-only'], '--observe-only takes no place'],
    [['--steps', 'a', ...counted, '--progress-total', '2'], '--progress-match counts'],
  ] as const)
    expect(() => run(...options)).toThrow(reason);
});
