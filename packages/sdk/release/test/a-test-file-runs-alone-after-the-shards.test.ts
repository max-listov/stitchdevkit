import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ambientEnvironmentWithoutInspector } from '../../src/command.ts';
import { parseBunTestSummary } from '../src/foreign-text/bun-test.ts';
import { dealBunTestFiles } from '../src/node/bun-test-alone.ts';
import {
  computeAutoShardCount,
  describeAutoShardDecision,
} from '../src/node/bun-test-shard-count.ts';
import { runShardedBunTest } from '../src/node/bun-test-shards.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { formatShardReentryArgs, type ShardOptions } from '../src/node/run-shard-args.ts';

const roots = temporaryRoots();

/**
 * A project whose files write when they begin and end. With `MEET` each waits until all three have
 * begun, which they only do in processes beside each other.
 */
async function project(red: readonly string[] = []) {
  const root = await roots('bun-test-alone-');
  const repo = path.join(root, 'repo');
  await mkdir(path.join(repo, 'timed'), { recursive: true });
  const log = path.join(root, 'log');
  for (const name of ['a', 'b', 'timed/disk'])
    await writeFile(
      path.join(repo, `${name}.test.ts`),
      `import { afterAll, expect, test } from 'bun:test';
import { appendFileSync, readFileSync } from 'node:fs';
const log = ${JSON.stringify(log)};
test('${name}', async () => {
  appendFileSync(log, 'begin ${name}\\n');
  while (process.env.MEET && readFileSync(log, 'utf8').split('begin ').length < 4)
    await Bun.sleep(10);
  expect(${red.includes(name)}).toBe(false);
  expect(process.env.TMPDIR).toBeString();
});
afterAll(() => appendFileSync(log, 'end ${name}\\n'));
`,
    );
  const run = async (options: ShardOptions & { shards?: number; meet?: boolean }) => {
    const { shards = 3, meet = false, ...given } = options;
    const said: string[] = [];
    await writeFile(log, '');
    const exitCode = await runShardedBunTest({
      argv: [process.execPath, 'test', '--timeout', '20000'],
      shards,
      ...given,
      cwd: repo,
      environment: ambientEnvironmentWithoutInspector({
        XDG_CACHE_HOME: path.join(root, 'cache'),
        ...(meet ? { MEET: '1' } : {}),
      }),
      report: (line) => said.push(line),
      writeStdout: () => {},
      writeStderr: () => {},
    });
    const order = (await readFile(log, 'utf8')).trim().split('\n');
    return { exitCode, said: said.join('\n'), order };
  };
  return { repo, run };
}

describe('devkit run --shards --alone', () => {
  test('a file named alone begins when every shard has ended, and its tests are counted', async () => {
    const { run } = await project();
    const { exitCode, said, order } = await run({ alone: ['timed/disk.test.ts'] });
    expect(exitCode).toBe(0);
    expect(order.slice(-2)).toEqual(['begin timed/disk', 'end timed/disk']);
    expect(order.slice(0, -2).toSorted()).toEqual([
      'begin a',
      'begin b',
      'end a',
      'end b',
    ]);
    expect(said).toContain('→ alone: 1 test file, after the shards');
    expect(said).toContain(
      'devkit run shards: 2 shards, 3 files (1 alone), 3 pass, 0 fail',
    );
    /* Whoever reads the last summary of the output reads the whole run, not one shard of it. */
    expect(parseBunTestSummary(said)).toMatchObject({
      hasSummary: true,
      pass: 3,
      fail: 0,
      assertions: 6,
      filesRan: 3,
    });

    /* Control: without the option the same three files are in processes beside each other. */
    const beside = await run({ meet: true });
    expect(beside.exitCode).toBe(0);
    expect(beside.order.slice(0, 3).toSorted()).toEqual([
      'begin a',
      'begin b',
      'begin timed/disk',
    ]);
  }, 60_000);

  test('a red file alone makes the run red, and red shards do not keep it out', async () => {
    const [alone, shard] = await Promise.all([project(['timed/disk']), project(['a'])]);
    const [first, second] = await Promise.all([
      alone.run({ alone: ['./timed/disk.test.ts'] }),
      shard.run({ alone: ['timed/disk.test.ts'] }),
    ]);
    expect(first.exitCode).toBe(1);
    expect(first.said).toContain('→ the files alone failed (exit 1)');
    expect(parseBunTestSummary(first.said)).toMatchObject({ pass: 2, fail: 1 });
    expect(second.exitCode).toBe(1);
    expect(second.order.at(-1)).toBe('end timed/disk');
    expect(parseBunTestSummary(second.said)).toMatchObject({ pass: 2, fail: 1 });
  }, 60_000);

  test('one process runs every file by itself, so there the option changes nothing', async () => {
    const { run } = await project();
    const { exitCode, said, order } = await run({
      shards: 1,
      alone: ['timed/disk.test.ts'],
    });
    expect(exitCode).toBe(0);
    expect(said).not.toContain('alone');
    expect(order.filter((line) => line.startsWith('begin'))).toHaveLength(3);
  }, 60_000);

  test('the list is checked, and serves a run of one folder too', async () => {
    const { repo, run } = await project();
    const deal = (args: string[], alone: string[]) =>
      dealBunTestFiles({ argv: ['bun', 'test', ...args], cwd: repo, alone });
    expect(await deal(['--timeout', '9', 'timed'], ['a.test.ts'])).toEqual({
      argv: ['bun', 'test', '--timeout', '9', 'timed'],
      testFiles: 1,
      alone: null,
    });
    expect(await deal(['--timeout', '9'], ['b.test.ts', './timed/disk.test.ts'])).toEqual(
      {
        argv: ['bun', 'test', '--timeout', '9', './a.test.ts'],
        testFiles: 1,
        alone: {
          argv: ['bun', 'test', '--timeout', '9', './b.test.ts', './timed/disk.test.ts'],
          files: 2,
        },
      },
    );
    await expect(deal([], ['timed/dsk.test.ts'])).rejects.toThrow(
      'run-alone-file-missing: --alone timed/dsk.test.ts is not a test file here',
    );
    await expect(deal(['--changed'], ['a.test.ts'])).rejects.toThrow(
      'run-alone-files-unknown',
    );
    await expect(run({ alone: ['timed'] })).rejects.toThrow('run-alone-file-missing');
  });

  test('--max-shards bounds what auto chooses and says so', () => {
    const machine = {
      cpuPercent: null,
      memoryLimitMb: null,
      availableParallelism: 18,
      concurrentRuns: 1,
      waveConcurrency: 1,
      shardMemory: { mb: 512, source: 'declared' as const },
      testFiles: 300,
    };
    expect(computeAutoShardCount(machine)).toBe(8);
    expect(computeAutoShardCount({ ...machine, maxShards: 6 })).toBe(6);
    expect(computeAutoShardCount({ ...machine, maxShards: 32 })).toBe(8);
    expect(describeAutoShardDecision({ ...machine, shards: 6, maxShards: 6 })).toBe(
      '→ shards: 6 (no envelope, per shard 512 MiB declared, 300 test files, at most 6 asked)',
    );
  });

  test('the options are read, refused where they mean nothing, and reach the run inside a scope', () => {
    const run = ['--label', 'tests', '--kind', 'test'];
    const command = ['--', 'bun', 'test'];
    const parsed = parseRunArguments([
      ...run,
      ...['--shards', 'auto', '--max-shards', '6'],
      ...['--alone', 'a.test.ts', '--alone', 'b.test.ts'],
      ...command,
    ]);
    expect(parsed).toMatchObject({ maxShards: 6, alone: ['a.test.ts', 'b.test.ts'] });
    const { shards, argv } = parsed;
    if (shards === undefined || argv === undefined) throw new Error('a sharded run');
    expect(
      parseRunArguments(formatShardReentryArgs({ ...parsed, shards, argv })),
    ).toEqual(parsed);
    for (const [options, why] of [
      [['--shards', '4', '--max-shards', '6'], '--max-shards limits --shards auto'],
      [['--shards', 'auto', '--max-shards', '0'], 'refused: --max-shards 0'],
      [['--shards', 'auto', '--max-shards', 'auto'], 'refused: --max-shards auto'],
      [['--shards', 'auto', '--alone', '--max-shards'], 'refused: --alone --max-shards'],
      [['--alone', 'a.test.ts'], '--alone keeps a test file away from the shards'],
    ] as const)
      expect(() => parseRunArguments([...run, ...options, ...command])).toThrow(why);
  });
});
