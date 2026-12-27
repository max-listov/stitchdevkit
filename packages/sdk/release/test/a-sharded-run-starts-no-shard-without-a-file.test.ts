import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bunTestSelection, listBunTestFiles } from '../src/node/bun-test-files.ts';
import {
  boundRequestedShards,
  computeAutoShardCount,
  describeAutoShardDecision,
  type ShardMemoryNeed,
} from '../src/node/bun-test-shard-count.ts';
import { runShardedBunTest } from '../src/node/bun-test-shards.ts';

const tempRoot = temporaryRoots();

/** How many files the list has, or `null` when they cannot be told. */
const countBunTestFiles = async (input: Parameters<typeof listBunTestFiles>[0]) =>
  (await listBunTestFiles(input))?.length ?? null;

const TEST_BODY =
  "import { expect, test } from 'bun:test';\ntest('t', () => expect(1).toBe(1));\n";

/** A tree with every kind of file Bun's discovery takes, filters and passes over. */
async function discoveryTree(): Promise<string> {
  const root = path.join(await tempRoot('bun-test-files-'), 'project');
  for (const file of [
    'a/x.test.ts',
    'b/a/x.test.ts',
    'c/y_spec.js',
    'c/z.spec.mts',
    'c/plain.ts',
    '.hidden/h.test.ts',
    'node_modules/p/n.test.ts',
    'vendor/v_test.tsx',
  ])
    await Bun.write(path.join(root, file), TEST_BODY);
  return root;
}

/** How many files Bun itself runs for these arguments; 0 when it finds none. */
async function filesBunRuns(cwd: string, args: readonly string[]): Promise<number> {
  const result = await runProcess([process.execPath, 'test', ...args], cwd, {
    timeoutMs: 60_000,
  });
  const ran = /Ran \d+ tests? across (\d+) files?\./u.exec(
    `${result.stdout}\n${result.stderr}`,
  );
  return ran === null ? 0 : Number(ran[1]);
}

describe('a sharded run counts the files it runs', () => {
  test('the count is the one Bun runs, for paths, directories, filters and ignore patterns', async () => {
    const root = await discoveryTree();
    const cases: string[][] = [
      [],
      ['a/x.test.ts'],
      ['./a/x.test.ts'],
      ['a/'],
      ['x.test'],
      ['c'],
      ['./c'],
      ['c/plain.ts'],
      ['./c/plain.ts'],
      ['nomatch'],
      ['./a/x.test.ts', 'a/x'],
      ['--path-ignore-patterns=b/**', 'x.test'],
      ['--timeout', '300000', '--bail', '2', 'c'],
      [path.join(root, 'c')],
      ['.'],
    ];
    for (const args of cases) {
      const counted = await countBunTestFiles({
        argv: ['bun', 'test', ...args],
        cwd: root,
      });
      expect({ args, counted }).toEqual({
        args,
        counted: await filesBunRuns(root, args),
      });
    }
    /* Control: the count is not a constant that happens to fit; the cases above differ. */
    expect(
      new Set(
        await Promise.all(
          cases.map((args) =>
            countBunTestFiles({ argv: ['bun', 'test', ...args], cwd: root }),
          ),
        ),
      ).size,
    ).toBeGreaterThan(3);
  }, 120_000);

  test('a bunfig ignore pattern is followed, and a moved root or an unknown flag is not counted', async () => {
    const root = await discoveryTree();
    await Bun.write(
      path.join(root, 'bunfig.toml'),
      '[test]\npathIgnorePatterns = ["vendor/**"]\n',
    );
    expect(await countBunTestFiles({ argv: ['bun', 'test'], cwd: root })).toBe(
      await filesBunRuns(root, []),
    );
    expect(await countBunTestFiles({ argv: ['bun', 'test'], cwd: root })).toBe(4);
    for (const flag of ['--changed', '--cwd=elsewhere', '--frobnicate'])
      expect(bunTestSelection(['bun', 'test', flag, 'c'])).toBeNull();
    expect(
      bunTestSelection(['bun', 'test', '--preload', './p.ts', '--isolate', '.']),
    ).toEqual({
      paths: ['.'],
      filters: [],
      ignorePatterns: null,
      flags: ['--preload', './p.ts', '--isolate'],
    });
    await Bun.write(path.join(root, 'bunfig.toml'), '[test]\nroot = "c"\n');
    expect(await countBunTestFiles({ argv: ['bun', 'test'], cwd: root })).toBeNull();
  }, 120_000);
});

describe('a sharded run starts no shard without a file', () => {
  test('--shards auto and --shards N take no more shards than files', () => {
    const assumed: ShardMemoryNeed = { mb: 2_048, source: 'assumed' };
    const node = {
      cpuPercent: 800,
      memoryLimitMb: 9_216,
      availableParallelism: 16,
      concurrentRuns: 1,
      waveConcurrency: 1,
      shardMemory: assumed,
    };
    expect(computeAutoShardCount({ ...node, testFiles: 2 })).toBe(2);
    /* Control: the same node with the files unknown, or more of them, keeps its memory count. */
    expect(computeAutoShardCount({ ...node, testFiles: null })).toBe(4);
    expect(computeAutoShardCount({ ...node, testFiles: 40 })).toBe(4);
    expect(
      describeAutoShardDecision({
        shards: 2,
        memoryLimitMb: 9_216,
        shardMemory: node.shardMemory,
        testFiles: 2,
      }),
    ).toBe(
      '→ shards: 2 (envelope 9216 MiB, per shard 2048 MiB assumed until a run measures it, 2 test files)',
    );
    expect(boundRequestedShards(4, 2)).toEqual({
      shards: 2,
      line: '→ shards: 2 (4 requested, 2 test files)',
    });
    expect(boundRequestedShards(4, 4)).toBeNull();
    expect(boundRequestedShards(4, null)).toBeNull();
  });

  test('two files under --shards 4 and --shards auto run in two shards, four files in four', async () => {
    const root = await tempRoot('shards-per-file-');
    const project = path.join(root, 'project');
    for (const name of ['one', 'two', 'three', 'four'])
      await Bun.write(path.join(project, `${name}.test.ts`), TEST_BODY);
    const run = async (shards: 4 | 'auto', files: readonly string[]) => {
      const lines: string[] = [];
      const exitCode = await runShardedBunTest({
        argv: ['bun', 'test', ...files],
        shards,
        cwd: project,
        environment: {
          declared: {
            PATH: Bun.env.PATH ?? '/usr/bin:/bin',
            HOME: root,
            XDG_CACHE_HOME: root,
          },
        },
        report: (line) => lines.push(line),
        writeStdout: () => {},
        writeStderr: () => {},
      });
      return {
        exitCode,
        decision: lines.find((line) => line.startsWith('→ shards: ')) ?? null,
        summary: lines.find((line) => line.startsWith('devkit run shards: ')) ?? null,
      };
    };
    const two = await run(4, ['one.test.ts', 'two.test.ts']);
    expect(two).toMatchObject({
      exitCode: 0,
      decision: '→ shards: 2 (4 requested, 2 test files)',
    });
    expect(two.summary).toStartWith('devkit run shards: 2 shards, 2 files, 2 pass');
    const auto = await run('auto', ['one.test.ts', 'two.test.ts']);
    expect(auto.exitCode).toBe(0);
    expect(auto.decision).toMatch(/^→ shards: [12] \(.*, 2 test files\)$/u);
    /* Control: four files fill the four requested shards, and nothing is said about the count. */
    const four = await run(4, []);
    expect(four).toMatchObject({ exitCode: 0, decision: null });
    expect(four.summary).toStartWith('devkit run shards: 4 shards, 4 files, 4 pass');
  }, 120_000);
});
