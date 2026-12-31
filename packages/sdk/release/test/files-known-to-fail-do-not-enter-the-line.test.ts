import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type NodeRunHistory,
  readNodeRunHistory,
} from 'stitchdevkit/release/run-observation';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { flakesOf } from '../../src/run-same-files.ts';
import { type RunTime, RunTimeSchema } from '../../src/run-times.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * A third of the runs of one day ended red, and they took two fifths of its processor time. A long suite stood in
 * the line behind a type check that had just failed on the same files.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

async function project() {
  const root = await tempRoot('known-failure-');
  const node = path.join(root, 'node');
  const tree = path.join(root, 'tree');
  await mkdir(path.join(tree, 'package'), { recursive: true });
  const queue = await stageRunQueue(node, 1);
  await requireProcess(['git', 'init', '-q'], tree);
  const edit = (text: string) => writeFile(path.join(tree, 'a.txt'), text);
  await edit('broken');
  const environment = Object.fromEntries(
    Object.entries({
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: node,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const run = async (
    label: string,
    command: string[],
    flags: string[] = [],
    cwd = tree,
  ) =>
    await runProcess(
      [
        process.execPath,
        ...['--no-env-file', RUN_CLI, '--label', label],
        ...['--kind', 'test', '--project', 'app-alpha', '--memory-mb', '1', '--no-wait'],
        ...[...flags, '--', ...command],
      ],
      cwd,
      { environment },
    );
  const history = async (label: string): Promise<NodeRunHistory | undefined> =>
    (
      await readNodeRunHistory({ label, progressRoot: path.join(queue, 'run-progress') })
    )[0];
  return { root, tree, edit, run, history };
}

test('a suite is refused before the line while its check is known to fail on these files', async () => {
  const { tree, edit, run, history } = await project();
  const check = ['grep', '-q', 'good', path.join(tree, 'a.txt')];
  const suite = () => run('suite', ['true'], ['--unless-failed', 'types']);
  /* Nobody checked these files yet, which is not the same as red. */
  expect((await suite()).exitCode).toBe(0);
  expect((await run('types', check)).exitCode).toBe(1);

  const refused = await suite();
  expect(refused.exitCode).toBe(75);
  expect(refused.stderr).toContain(
    'command not started: run-check-known-failed: "types" failed on these very files at ',
  );
  /* It asks the check of this checkout from any folder of it. */
  const below = path.join(tree, 'package');
  const fromBelow = await run('suite', ['true'], ['--unless-failed', 'types'], below);
  expect(fromBelow.exitCode).toBe(75);
  expect((await run('suite', ['true'])).exitCode).toBe(0);

  /* One byte of the files is another tree. */
  await edit('broken.');
  expect((await suite()).exitCode).toBe(0);
  await edit('good');
  expect((await run('types', check)).exitCode).toBe(0);
  expect((await suite()).exitCode).toBe(0);
  await edit('broken');
  expect((await suite()).exitCode).toBe(75);
  expect((await history('suite'))?.totalRuns).toBe(4);
});

test('a run that ends otherwise on the same files is a flake, and says it', async () => {
  const { root, edit, run, history } = await project();
  const outside = path.join(root, 'outside');
  const command = ['test', '-e', outside];
  expect((await run('suite', command)).stderr).not.toContain('flake');
  await writeFile(outside, '');
  const second = await run('suite', command);
  expect(second.exitCode).toBe(0);
  expect(second.stderr).toMatch(
    /→ flake: it passed, and it failed at \S+ on the same files/u,
  );
  /* The third agrees with the second, and the fourth ran on other files. */
  expect((await run('suite', command)).stderr).not.toContain('flake');
  await edit('edited');
  expect((await run('suite', command)).stderr).not.toContain('flake');
  const kept = await history('suite');
  expect(kept?.totalRuns).toBe(4);
  expect(kept?.flakes).toEqual([
    {
      id: kept?.runs[2]?.id ?? '',
      earlierId: kept?.runs[3]?.id ?? '',
      at: kept?.runs[2]?.finishedAt ?? '',
      status: 'passed',
    },
  ]);
});

test('runs whose files, command or build are not the same are no flake', () => {
  const ran = (status: RunTime['status'], given: Partial<RunTime> = {}): RunTime =>
    RunTimeSchema.parse({
      schema: 'run-time/v1',
      id: crypto.randomUUID(),
      label: 'suite',
      project: null,
      kind: 'test',
      status,
      cwd: '/tree',
      startedAt: '2026-01-01T00:00:00Z',
      finishedAt: '2026-01-01T00:01:00Z',
      durationMs: 60_000,
      failedStep: null,
      steps: [],
      command: 'suite',
      revision: { commit: null, tree: 'a'.repeat(64) },
      ...given,
    });
  const red = ran('failed');
  expect(flakesOf([red, ran('passed')])).toHaveLength(1);
  expect(flakesOf([ran('passed'), red])).toMatchObject([{ status: 'failed' }]);
  expect(flakesOf([red, ran('aborted'), ran('passed')])).toHaveLength(1);
  for (const other of [
    ran('failed'),
    ran('aborted'),
    ran('passed', { command: 'suite --one' }),
    ran('passed', { command: null }),
    ran('passed', { cwd: '/other' }),
    ran('passed', { revision: null }),
    ran('passed', { revision: { commit: null, tree: 'b'.repeat(64) } }),
    ran('passed', { sourcesAt: '2026-01-01T00:00:00Z' }),
  ])
    expect(flakesOf([red, other])).toEqual([]);
});

test('the flags belong to a run that takes a place', () => {
  const asked = (flags: string[], kind = 'test') =>
    parseRunArguments(['--label', 'suite', '--kind', kind, ...flags, '--', 'true']);
  expect(asked(['--heavy', '--unless-failed', 'types'])).toMatchObject({
    heavy: true,
    unlessFailed: ['types'],
  });
  for (const flags of [['--heavy'], ['--unless-failed', 'types']]) {
    expect(() => asked([...flags, '--observe-only'])).toThrow('does not apply');
    expect(() => asked([...flags, '--deadline', '5'], 'wait')).toThrow('does not apply');
  }
  expect(() => asked(['--unless-failed', 'Not A Label'])).toThrow('refused');
});
