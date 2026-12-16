import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { ambientEnvironmentWithoutInspector } from '../../src/command.ts';
import {
  formatBunTestFailureTail,
  parseBunTestSummary,
} from '../src/foreign-text/bun-test.ts';
import { createShardLineBuffer } from '../src/node/bun-test-shard-results.ts';
import {
  resolveShardScratchBase,
  runShardedBunTest,
  runShardedBunTestInNodePlace,
} from '../src/node/bun-test-shards.ts';
import {
  BunTestTimingsSchema,
  mergeBunTestTimingsCache,
  readValidBunTestTimings,
  resolveBunTestTimingsCachePath,
} from '../src/node/bun-test-timings.ts';
import { formatRunUsage, parseRunArguments } from '../src/node/run-place-args.ts';
import { runNodePlaceCli } from '../src/node/run-place-cli.ts';

const tempRoot = temporaryRoots();
const runPlaceCliPath = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

describe('devkit-run --shards argument parsing and usage', () => {
  test('formatRunUsage names --shards for both devkit-run and devkit run', () => {
    expect(formatRunUsage('devkit-run')).toContain('Usage: devkit-run ');
    expect(formatRunUsage('devkit-run')).toContain('[--shards <N|auto>]');
    expect(formatRunUsage('devkit run')).toContain('Usage: devkit run ');
    expect(formatRunUsage('devkit run')).toContain('[--shards <N|auto>]');
  });

  test('parses valid --shards values and allows non-conflicting bun test flags', () => {
    expect(
      parseRunArguments([
        '--label',
        'pkg-test',
        '--kind',
        'test',
        '--shards',
        'auto',
        '--',
        'bun',
        'test',
        '--dots',
        '--reporter=dots',
        '--timeout',
        '5000',
        '--',
        '--watch',
      ]),
    ).toEqual({
      label: 'pkg-test',
      kind: 'test',
      shards: 'auto',
      argv: [
        'bun',
        'test',
        '--dots',
        '--reporter=dots',
        '--timeout',
        '5000',
        '--',
        '--watch',
      ],
    });
    expect(
      parseRunArguments([
        '--label',
        'pkg-test',
        '--kind',
        'test',
        '--observe-only',
        '--shards',
        '32',
        '--',
        process.execPath,
        'test',
        '--reporter',
        'dots',
      ]).shards,
    ).toBe(32);
    expect(
      parseRunArguments([
        '--label',
        'pkg-test',
        '--kind',
        'test',
        '--shards',
        '1',
        '--',
        '/usr/local/bin/bun',
        'test',
      ]).shards,
    ).toBe(1);
  });

  test('rejects invalid --shards counts, incompatible options, non-bun-test commands and conflicting flags with exit 64', async () => {
    const invalidCases: readonly string[][] = [
      ['--label', 'a', '--kind', 'test', '--shards', '0', '--', 'bun', 'test'],
      ['--label', 'a', '--kind', 'test', '--shards', '33', '--', 'bun', 'test'],
      ['--label', 'a', '--kind', 'test', '--shards', '-2', '--', 'bun', 'test'],
      ['--label', 'a', '--kind', 'test', '--shards', 'many', '--', 'bun', 'test'],
      ['--label', 'a', '--kind', 'test', '--shards', '--', 'bun', 'test'],
      ['--label', 'a', '--kind', 'test', '--shards', '2', '--plan', 'p.json'],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--attempts',
        '2',
        '--',
        'bun',
        'test',
      ],
      ['--label', 'a', '--kind', 'test', '--shards', '2', '--', 'node', 'test'],
      ['--label', 'a', '--kind', 'test', '--shards', '2', '--', 'bun', 'run', 'test'],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--shard=1/2',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--shard',
        '1/2',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--timings=t.json',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--timings',
        't.json',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--update-timings',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--parallel',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--parallel=4',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--reporter=junit',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--reporter',
        'junit',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--reporter-outfile=x.xml',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--reporter-outfile',
        'x.xml',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--coverage',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--coverage-reporter=lcov',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--coverage-reporter',
        'lcov',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--coverage-dir=cov',
      ],
      [
        '--label',
        'a',
        '--kind',
        'test',
        '--shards',
        '2',
        '--',
        'bun',
        'test',
        '--coverage-dir',
        'cov',
      ],
      ['--label', 'a', '--kind', 'test', '--shards', '2', '--', 'bun', 'test', '--watch'],
    ];
    for (const args of invalidCases) {
      expect(() => parseRunArguments(args)).toThrow();
    }
    expect(await runNodePlaceCli(invalidCases[0] ?? [])).toBe(64);
    expect(await runNodePlaceCli(['--help'])).toBe(0);
    expect(await runNodePlaceCli(['-h'])).toBe(0);
  });
});

describe('foreign-text bun test summary parser', () => {
  test('parses default ANSI output, --dots output, last block only, empty shards, preload early exit and no-tests notices', () => {
    const ansiDefault = [
      '\u001b[2m--shard=1/3:\u001b[0m running 1/2 test files',
      ' 99 fail',
      'Ran 99 tests across 9 files. [1.00ms]',
      '',
      '\u001b[32m 3 pass\u001b[0m',
      ' \u001b[33m1 skip\u001b[0m',
      ' \u001b[35m1 todo\u001b[0m',
      ' 2 filtered out',
      ' 0 fail',
      ' 4 expect() calls',
      'Ran 5 tests across 1 file. [230.00ms]',
    ].join('\n');
    expect(parseBunTestSummary(ansiDefault)).toEqual({
      hasSummary: true,
      noTestsFound: false,
      pass: 3,
      fail: 0,
      skip: 1,
      todo: 1,
      errors: 0,
      filesRan: 1,
      totalFiles: 2,
    });

    const dotsFail = [
      '--shard=2/2: running 2/4 test files',
      '....',
      '0 pass',
      '2 fail',
      '2 errors',
      'Ran 2 tests across 2 files. [120.00ms]',
    ].join('\n');
    expect(parseBunTestSummary(dotsFail)).toEqual({
      hasSummary: true,
      noTestsFound: false,
      pass: 0,
      fail: 2,
      skip: 0,
      todo: 0,
      errors: 2,
      filesRan: 2,
      totalFiles: 4,
    });

    const emptyShard = [
      '--shard=3/3: running 0/2 test files',
      '',
      ' 0 pass',
      ' 0 fail',
      'Ran 0 tests across 0 files. [3.00ms]',
    ].join('\n');
    expect(parseBunTestSummary(emptyShard)).toEqual({
      hasSummary: true,
      noTestsFound: false,
      pass: 0,
      fail: 0,
      skip: 0,
      todo: 0,
      errors: 0,
      filesRan: 0,
      totalFiles: 2,
    });

    const earlyExit = '--shard=1/2: running 1/2 test files\n\nsrc/a.test.ts:\n';
    expect(parseBunTestSummary(earlyExit)).toEqual({
      hasSummary: false,
      noTestsFound: false,
      pass: 0,
      fail: 0,
      skip: 0,
      todo: 0,
      errors: 0,
      filesRan: null,
      totalFiles: 2,
    });

    const noTests = 'No tests found!\n\nTests need ".test" in the filename\n';
    expect(parseBunTestSummary(noTests)).toEqual({
      hasSummary: false,
      noTestsFound: true,
      pass: 0,
      fail: 0,
      skip: 0,
      todo: 0,
      errors: 0,
      filesRan: null,
      totalFiles: null,
    });

    expect(formatBunTestFailureTail('\u001b[31mline1\u001b[0m\n\nline2\n', 1)).toBe(
      'line2',
    );
  });

  test('reads the empty-suite notice in the words Bun uses for a person and for an agent', () => {
    /* As Bun 1.4.5 prints them: with `AGENT=0` (or no agent variables) and with `AGENT=1`. */
    const notices = [
      'No tests found!\n\nTests need ".test" in the filename\n',
      'The following filters did not match any test files:\n .\n',
      '\u001b[33mThe following filters did not match any test files in --cwd="/tmp/x y":\u001b[0m\n .\n',
      'error: 0 test files matching **{.test,.spec,_test_,_spec_}.{js,ts,jsx,tsx} in --cwd="/tmp/x"\n',
    ];
    for (const notice of notices)
      expect(parseBunTestSummary(notice).noTestsFound, notice).toBe(true);
    /* Control: a filter line or a failure that only mentions the words is not the notice. */
    expect(
      parseBunTestSummary('error: 0 test files matching were expected\n').noTestsFound,
    ).toBe(false);
  });
});

describe('out-of-git bun test timings cache', () => {
  test('rejects cache inside cwd or git worktree, ignores corrupt files, and merges atomically with 0700/0600 modes', async () => {
    const base = await tempRoot('bun-timings-');
    const repo = path.join(base, 'repo');
    const subpkg = path.join(repo, 'packages', 'alpha');
    const cacheRoot = path.join(base, 'xdg-cache');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(subpkg, { recursive: true });
    await mkdir(cacheRoot, { recursive: true });

    const warnings: string[] = [];
    const report = (line: string) => warnings.push(line);

    expect(
      await resolveBunTestTimingsCachePath({
        cwd: subpkg,
        environment: { XDG_CACHE_HOME: path.join(repo, '.cache-inside-repo') },
        report,
      }),
    ).toBeNull();
    expect(warnings.at(-1)).toContain('Git worktree');

    const linkCache = path.join(base, 'symlink-cache');
    await symlink(repo, linkCache);
    expect(
      await resolveBunTestTimingsCachePath({
        cwd: subpkg,
        environment: { XDG_CACHE_HOME: linkCache },
        report,
      }),
    ).toBeNull();

    const cachePath = await resolveBunTestTimingsCachePath({
      cwd: subpkg,
      environment: { XDG_CACHE_HOME: cacheRoot },
      report,
    });
    expect(cachePath).not.toBeNull();
    if (cachePath === null) throw new Error('expected cache path');

    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(cachePath, '{corrupt json');
    expect(await readValidBunTestTimings(cachePath, { report })).toBeNull();

    const shard1 = path.join(base, 'shard-1.json');
    const shard2 = path.join(base, 'shard-2.json');
    await writeFile(shard1, JSON.stringify({ version: 1, files: { 'a.test.ts': 120 } }));
    await writeFile(shard2, JSON.stringify({ version: 1, files: { 'b.test.ts': 450 } }));
    await mergeBunTestTimingsCache({
      cachePath,
      shardTimingsFiles: [shard1, shard2],
      report,
    });

    const loaded = BunTestTimingsSchema.parse(
      JSON.parse(await readFile(cachePath, 'utf8')),
    );
    expect(loaded).toEqual({
      version: 1,
      files: { 'a.test.ts': 120, 'b.test.ts': 450 },
    });
    expect((await stat(cachePath)).mode & 0o777).toBe(0o600);

    const freshDir = path.join(base, 'fresh-xdg');
    const freshPath = await resolveBunTestTimingsCachePath({
      cwd: subpkg,
      environment: { XDG_CACHE_HOME: freshDir },
      report,
    });
    if (freshPath === null) throw new Error('expected fresh cache path');
    await mergeBunTestTimingsCache({
      cachePath: freshPath,
      shardTimingsFiles: [shard1],
      report,
    });
    expect((await stat(path.dirname(freshPath))).mode & 0o777).toBe(0o700);
    expect((await stat(freshPath)).mode & 0o777).toBe(0o600);
  });
});

describe('sharded bun test execution', () => {
  test('runs N shards with isolated TMPDIRs, cleans scratch, writes out-of-git timings cache, and reuses it on rerun', async () => {
    const base = await tempRoot('bun-shards-ok-');
    const repo = path.join(base, 'repo');
    const cacheRoot = path.join(base, 'cache');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(cacheRoot, { recursive: true });

    for (const name of ['one', 'two', 'three']) {
      await writeFile(
        path.join(repo, `${name}.test.ts`),
        [
          "import { expect, test } from 'bun:test';",
          "import { readdirSync, writeFileSync } from 'node:fs';",
          "import path from 'node:path';",
          `test('${name}', () => {`,
          '  const tmp = process.env.TMPDIR;',
          '  expect(typeof tmp).toBe("string");',
          `  writeFileSync(path.join(tmp ?? '', '${name}.marker'), 'ok');`,
          '  const entries = readdirSync(tmp ?? "");',
          `  expect(entries).toEqual(['${name}.marker']);`,
          '  console.log("SHARD_TMP=" + tmp);',
          '});',
        ].join('\n'),
      );
    }

    const lines: string[] = [];
    let capturedStdout = '';
    const env = ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheRoot });
    const exit1 = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 3,
      cwd: repo,
      environment: env,
      report: (line) => lines.push(line),
      writeStdout: (bytes) => {
        capturedStdout += new TextDecoder().decode(bytes);
      },
      writeStderr: () => {},
    });
    expect(exit1).toBe(0);
    expect(
      lines.some((l) =>
        /^devkit-run shards: 3 shards, 3 files, 3 pass, 0 fail, 0 skip, wall \d+\.\ds \(sum \d+\.\ds\)$/u.test(
          l,
        ),
      ),
    ).toBe(true);

    const tmps = capturedStdout
      .split('\n')
      .filter((line) => line.startsWith('SHARD_TMP='))
      .map((line) => line.slice('SHARD_TMP='.length).trim());
    expect(tmps).toHaveLength(3);
    expect(new Set(tmps).size).toBe(3);
    for (const tmpDir of tmps) {
      expect(await stat(tmpDir).catch(() => null)).toBeNull();
    }

    const cachePath = await resolveBunTestTimingsCachePath({
      cwd: repo,
      environment: { XDG_CACHE_HOME: cacheRoot },
    });
    expect(cachePath).not.toBeNull();
    if (cachePath === null) throw new Error('expected cache path');
    expect(cachePath.startsWith(repo)).toBe(false);
    const cached = await readValidBunTestTimings(cachePath);
    expect(cached).not.toBeNull();
    expect(Object.keys(cached?.files ?? {})).toHaveLength(3);

    const exit2 = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 3,
      cwd: repo,
      environment: env,
      report: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(exit2).toBe(0);

    /* More shards than files starts a shard per file and stays green, and shards: 1 runs directly. */
    const exitEmptyShards = await runShardedBunTest({
      argv: [process.execPath, 'test', 'one.test.ts', 'two.test.ts'],
      shards: 4,
      cwd: repo,
      environment: env,
      report: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(exitEmptyShards).toBe(0);

    const exitSingle = await runShardedBunTest({
      argv: [process.execPath, 'test', 'one.test.ts'],
      shards: 1,
      cwd: repo,
      environment: env,
      report: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(exitSingle).toBe(0);
  }, 30_000);

  test('fails closed on failing test, preload error, early process.exit(0) in preload, and 0 files without --pass-with-no-tests', async () => {
    const base = await tempRoot('bun-shards-neg-');
    const cacheRoot = path.join(base, 'cache');
    await mkdir(cacheRoot, { recursive: true });
    const env = ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheRoot });

    /* 1. Failing test + passing test: non-zero exit and only passing shard timings merged. */
    const mixedDir = path.join(base, 'mixed');
    await mkdir(mixedDir, { recursive: true });
    await writeFile(
      path.join(mixedDir, 'pass.test.ts'),
      "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n",
    );
    await writeFile(
      path.join(mixedDir, 'fail.test.ts'),
      "import { expect, test } from 'bun:test'; test('bad', () => expect(1).toBe(2));\n",
    );
    const mixedLines: string[] = [];
    const mixedExit = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 2,
      cwd: mixedDir,
      environment: env,
      report: (line) => mixedLines.push(line),
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(mixedExit).not.toBe(0);
    expect(mixedLines.some((l) => l.includes('failed (exit 1)'))).toBe(true);
    const mixedCachePath = await resolveBunTestTimingsCachePath({
      cwd: mixedDir,
      environment: { XDG_CACHE_HOME: cacheRoot },
    });
    if (mixedCachePath === null) throw new Error('expected mixed cache path');
    const mixedCached = await readValidBunTestTimings(mixedCachePath);
    expect(Object.keys(mixedCached?.files ?? {})).toHaveLength(1);
    expect(Object.keys(mixedCached?.files ?? {})[0]).toContain('pass.test.ts');

    /* 2. Preload throws error. */
    const preloadDir = path.join(base, 'preload');
    await mkdir(preloadDir, { recursive: true });
    await writeFile(
      path.join(preloadDir, 'ok.test.ts'),
      "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n",
    );
    await writeFile(
      path.join(preloadDir, 'boom.ts'),
      "throw new Error('preload-failed');\n",
    );
    expect(
      await runShardedBunTest({
        argv: [process.execPath, 'test', '--preload', './boom.ts', '.'],
        shards: 2,
        cwd: preloadDir,
        environment: env,
        report: () => {},
        writeStdout: () => {},
        writeStderr: () => {},
      }),
    ).not.toBe(0);

    /* 3. Preload calls process.exit(0) early -> caught as missing summary (even with --pass-with-no-tests). */
    await writeFile(path.join(preloadDir, 'early-exit.ts'), 'process.exit(0);\n');
    const earlyLines: string[] = [];
    const earlyExit = await runShardedBunTest({
      argv: [
        process.execPath,
        'test',
        '--preload',
        './early-exit.ts',
        '--pass-with-no-tests',
        '.',
      ],
      shards: 2,
      cwd: preloadDir,
      environment: env,
      report: (line) => earlyLines.push(line),
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(earlyExit).toBe(1);
    expect(
      earlyLines.some((l) => l.includes('exited 0 without a bun test summary')),
    ).toBe(true);

    /*
     * 4. Empty dir: fails without --pass-with-no-tests, passes with --pass-with-no-tests, whether
     * Bun takes its caller for a person or for an agent (it words the notice differently).
     */
    const emptyDir = path.join(base, 'empty');
    await mkdir(emptyDir, { recursive: true });
    for (const agent of ['0', '1']) {
      const asCaller = ambientEnvironmentWithoutInspector({
        XDG_CACHE_HOME: cacheRoot,
        AGENT: agent,
      });
      for (const filter of [['.'], []]) {
        expect(
          await runShardedBunTest({
            argv: [process.execPath, 'test', ...filter],
            shards: 2,
            cwd: emptyDir,
            environment: asCaller,
            report: () => {},
            writeStdout: () => {},
            writeStderr: () => {},
          }),
          `AGENT=${agent} ${filter.join(' ')}`,
        ).not.toBe(0);
        expect(
          await runShardedBunTest({
            argv: [process.execPath, 'test', '--pass-with-no-tests', ...filter],
            shards: 2,
            cwd: emptyDir,
            environment: asCaller,
            report: () => {},
            writeStdout: () => {},
            writeStderr: () => {},
          }),
          `AGENT=${agent} --pass-with-no-tests ${filter.join(' ')}`,
        ).toBe(0);
      }
    }
  }, 30_000);

  test('AbortSignal and SIGTERM stop all shard descendants without orphans', async () => {
    const base = await tempRoot('bun-shards-abort-');
    const suiteDir = path.join(base, 'suite');
    const cacheRoot = path.join(base, 'cache');
    await mkdir(suiteDir, { recursive: true });
    await mkdir(cacheRoot, { recursive: true });
    const pidFile = path.join(base, 'descendant.pid');

    await writeFile(
      path.join(suiteDir, 'hang-a.test.ts'),
      [
        "import { test } from 'bun:test';",
        "import { writeFileSync } from 'node:fs';",
        "test('waits', async () => {",
        "  const child = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });",
        `  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        '  await child.exited;',
        '}, 30_000);',
      ].join('\n'),
    );
    await writeFile(
      path.join(suiteDir, 'hang-b.test.ts'),
      "import { test } from 'bun:test'; test('quick', () => {});\n",
    );

    /* AbortSignal path */
    const ac = new AbortController();
    const runPromise = runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 2,
      cwd: suiteDir,
      environment: ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheRoot }),
      signal: ac.signal,
      report: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    });
    await until(() => Bun.file(pidFile).exists(), 10_000, 'descendant pid written');
    const pid1 = Number((await readFile(pidFile, 'utf8')).trim());
    expect(pid1).toBeGreaterThan(0);
    ac.abort(new Error('test-cancel'));
    await expect(runPromise).rejects.toThrow('test-cancel');
    await until(() => !isPidAlive(pid1), 5_000, 'descendant killed on AbortSignal');

    /* SIGTERM path via disposable child devkit-run --observe-only --shards 2 */
    const pidFile2 = path.join(base, 'descendant2.pid');
    await writeFile(
      path.join(suiteDir, 'hang-a.test.ts'),
      [
        "import { test } from 'bun:test';",
        "import { writeFileSync } from 'node:fs';",
        "test('waits', async () => {",
        "  const child = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });",
        `  writeFileSync(${JSON.stringify(pidFile2)}, String(child.pid));`,
        '  await child.exited;',
        '}, 30_000);',
      ].join('\n'),
    );
    const child = spawnUnderTest(
      [
        process.execPath,
        runPlaceCliPath,
        '--label',
        'shard-sig',
        '--kind',
        'test',
        '--observe-only',
        '--shards',
        '2',
        '--',
        process.execPath,
        'test',
        '.',
      ],
      {
        cwd: suiteDir,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...Bun.env, XDG_CACHE_HOME: cacheRoot },
      },
    );
    try {
      await until(() => Bun.file(pidFile2).exists(), 10_000, 'sigterm child pid written');
      const pid2 = Number((await readFile(pidFile2, 'utf8')).trim());
      child.kill('SIGTERM');
      const outcome = await collectProcess(child);
      expect(outcome.exitCode).toBe(143);
      await until(() => !isPidAlive(pid2), 5_000, 'descendant killed on SIGTERM');
    } finally {
      await stopProcessGroup(child);
    }
  }, 30_000);

  test('re-enters once inside a granted scope wrapper and returns refused when admission fails', async () => {
    const calls: Array<{ argv: readonly [string, ...string[]]; cwd?: string }> = [];
    const grantedOutcome = await runShardedBunTestInNodePlace({
      label: 'pkg-suite',
      kind: 'test',
      projectId: 'sample-app',
      task: 'sample:2026-01-01-task.md',
      memoryMb: 2048,
      shards: 'auto',
      argv: ['bun', 'test', 'packages/a'],
      runtimeMaxSeconds: 600,
      report: () => {},
      deps: {
        held: () => null,
        heldQueue: async () => null,
        disk: null,
        take: async () => ({
          status: 'granted',
          held: {
            unit: 'devkit-run-0123456789ab.scope',
            manager: 'system',
            scratchBytes: 1024,
            cpuPercent: 400,
          },
          wrapper: [
            '/usr/bin/systemd-run',
            '--scope',
            '--unit=devkit-run-0123456789ab.scope',
          ],
          memoryMb: 2048,
          release: async () => {},
        }),
        stop: async () => ({ status: 'stopped', unit: 'devkit-run-0123456789ab.scope' }),
        execute: async (argv, _env, _sig, cwd) => {
          calls.push({ argv, cwd });
          return 0;
        },
      },
    });
    expect(grantedOutcome).toEqual({ status: 'ran', exitCode: 0 });
    expect(calls).toHaveLength(1);
    const reentryArgv = calls[0]?.argv ?? [];
    expect(reentryArgv.slice(0, 3)).toEqual([
      '/usr/bin/systemd-run',
      '--scope',
      '--unit=devkit-run-0123456789ab.scope',
    ]);
    expect(reentryArgv).toContain('--shards');
    expect(reentryArgv).toContain('auto');
    expect(reentryArgv).toContain('--task');
    expect(reentryArgv).toContain('sample:2026-01-01-task.md');
    expect(reentryArgv).toContain('--memory-mb');
    expect(reentryArgv).toContain('2048');
    expect(reentryArgv.slice(-3)).toEqual(['bun', 'test', 'packages/a']);

    const refusedOutcome = await runShardedBunTestInNodePlace({
      label: 'pkg-suite',
      kind: 'test',
      shards: 2,
      argv: ['bun', 'test'],
      runtimeMaxSeconds: 600,
      report: () => {},
      deps: {
        held: () => null,
        heldQueue: async () => null,
        disk: null,
        take: async () => ({
          status: 'refused',
          message: 'run-admission-full: busy',
        }),
      },
    });
    expect(refusedOutcome).toEqual({
      status: 'refused',
      message: 'run-admission-full: busy',
    });

    /* End-to-end CLI invocation with --observe-only --shards 2 returns command exit code. */
    const cliDir = await tempRoot('bun-shards-cli-');
    const cacheDir = path.join(cliDir, 'cache');
    const pkgDir = path.join(cliDir, 'pkg');
    await mkdir(cacheDir, { recursive: true });
    await mkdir(pkgDir, { recursive: true });
    for (const name of ['cli', 'cli-two'])
      await writeFile(
        path.join(pkgDir, `${name}.test.ts`),
        `import { expect, test } from 'bun:test'; test('${name}', () => expect(2 + 2).toBe(4));\n`,
      );
    const cliRes = await runProcess(
      [
        process.execPath,
        runPlaceCliPath,
        '--label',
        'cli-sharded',
        '--kind',
        'test',
        '--observe-only',
        '--shards',
        '2',
        '--',
        process.execPath,
        'test',
        '.',
      ],
      pkgDir,
      {
        environmentWith: { XDG_CACHE_HOME: cacheDir },
        timeoutMs: 25_000,
      },
    );
    expect(cliRes.exitCode).toBe(0);
    expect(cliRes.stderr).toContain('devkit-run shards: 2 shards, 2 files, 2 pass');
  }, 30_000);

  test('disables cache on broken symlink into git worktree, uses cached timings to balance shards on rerun, and keeps pre-start failures out of onStart', async () => {
    const dir = await tempRoot('bun-shards-hardening-');
    const repoDir = path.join(dir, 'repo');
    const cacheDir = path.join(dir, 'cache');
    await mkdir(repoDir, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    await runProcess(['git', 'init', '-q'], repoDir);

    /* Broken symlink inside XDG_CACHE_HOME pointing to a nonexistent file inside the git repo. */
    const brokenCache = path.join(dir, 'broken-cache');
    await mkdir(path.join(brokenCache, 'stitchdevkit'), { recursive: true });
    await symlink(
      path.join(repoDir, 'nonexistent-target'),
      path.join(brokenCache, 'stitchdevkit', 'bun-test-timings'),
    );
    const reports: string[] = [];
    const resolvedBroken = await resolveBunTestTimingsCachePath({
      cwd: repoDir,
      environment: { XDG_CACHE_HOME: brokenCache },
      report: (line) => reports.push(line),
    });
    expect(resolvedBroken).toBeNull();
    expect(reports.some((line) => line.includes('disabled'))).toBe(true);

    /* Falsifiable rerun timing balance: 1 file seeded at 10s + 3 files at 1ms must split 1 vs 3 across 2 shards. */
    const runsLog = path.join(dir, 'shard-runs.log');
    for (const file of ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts']) {
      await writeFile(
        path.join(repoDir, file),
        `import { appendFileSync } from 'node:fs';\nimport { expect, test } from 'bun:test';\ntest(${JSON.stringify(file)}, () => {\n  appendFileSync(${JSON.stringify(runsLog)}, \`\${process.env.TMPDIR ?? ''}|${file}\\n\`);\n  expect(1).toBe(1);\n});\n`,
      );
    }
    const cachePath = await resolveBunTestTimingsCachePath({
      cwd: repoDir,
      environment: { XDG_CACHE_HOME: cacheDir },
    });
    expect(cachePath).not.toBeNull();
    if (cachePath === null) throw new Error('expected valid cachePath');
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      `${JSON.stringify({
        version: 1,
        files: {
          'a.test.ts': 10_000,
          'b.test.ts': 1,
          'c.test.ts': 1,
          'd.test.ts': 1,
        },
      })}\n`,
    );
    const exitCode = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 2,
      cwd: repoDir,
      environment: ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheDir }),
      report: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(exitCode).toBe(0);
    const entries = (await readFile(runsLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => line.split('|'));
    const byShard = new Map<string, string[]>();
    for (const [shardTmp, file] of entries) {
      if (!shardTmp || !file) continue;
      const list = byShard.get(shardTmp) ?? [];
      list.push(file);
      byShard.set(shardTmp, list);
    }
    const counts = [...byShard.values()].map((list) => list.length).sort((a, b) => a - b);
    expect(counts).toEqual([1, 3]);

    /* Pre-start failure (already-aborted signal during scratch acquisition) must throw before invoking onStart. */
    let started = false;
    await expect(
      runShardedBunTest({
        argv: [process.execPath, 'test', '.'],
        shards: 2,
        cwd: repoDir,
        environment: ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheDir }),
        signal: AbortSignal.abort(new Error('pre-start abort')),
        onStart: () => {
          started = true;
        },
        report: () => {},
      }),
    ).rejects.toThrow();
    expect(started).toBe(false);
  }, 30_000);

  test('keeps shard TMPDIR short enough for 103-byte Unix sockets when base TMPDIR is long (macOS layout) and preserves short TMPDIR', async () => {
    const base = await tempRoot('bun-shards-sock-');
    const repo = path.join(base, 'repo');
    const cacheDir = path.join(base, 'cache');
    /* Simulate macOS /private/var/folders/<2>/<30>/T (~56 bytes) where default scratch exceeds 103 bytes. */
    const longTmp = path.join(
      base,
      'var',
      'folders',
      'ab',
      'cdefghijklmnopqrstuvwxyz012345',
      'T',
    );
    await mkdir(repo, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    await mkdir(longTmp, { recursive: true });

    const shortBase = await resolveShardScratchBase({
      environment: { TMPDIR: longTmp },
    });
    expect(path.basename(shortBase)).toMatch(/^dk-/u);
    expect(Buffer.byteLength(shortBase) + '/s-XXXXXX/32'.length).toBeLessThanOrEqual(43);
    expect((await stat(shortBase)).mode & 0o777).toBe(0o700);

    const shortTmp = os.tmpdir();
    if (Buffer.byteLength(shortTmp) <= 10) {
      const preservedBase = await resolveShardScratchBase({
        environment: { TMPDIR: shortTmp },
      });
      expect(path.basename(preservedBase)).toMatch(/^stitchdevkit-/u);
      expect((await stat(preservedBase)).mode & 0o777).toBe(0o700);
    }

    for (const name of ['sock-a', 'sock-b']) {
      await writeFile(
        path.join(repo, `${name}.test.ts`),
        [
          "import { expect, test } from 'bun:test';",
          "import { mkdirSync, realpathSync, statSync } from 'node:fs';",
          "import net from 'node:net';",
          "import os from 'node:os';",
          "import path from 'node:path';",
          `test('${name} creates a real Unix socket under shard TMPDIR within 103 bytes', async () => {`,
          '  const tmp = realpathSync(os.tmpdir());',
          '  expect(Buffer.byteLength(tmp)).toBeLessThanOrEqual(43);',
          '  expect(statSync(tmp).mode & 0o777).toBe(0o700);',
          `  const sub = path.join(tmp, 'sub-${name}');`,
          '  mkdirSync(sub, { recursive: true });',
          "  const sock = path.join(sub, 'a.sock');",
          '  expect(Buffer.byteLength(sock)).toBeLessThanOrEqual(103);',
          '  const server = net.createServer();',
          '  await new Promise<void>((resolve, reject) => {',
          '    server.once("error", reject);',
          '    server.listen(sock, () => resolve());',
          '  });',
          '  await new Promise<void>((resolve) => server.close(() => resolve()));',
          '  console.log("SOCK_SHARD_TMP=" + tmp);',
          '});',
        ].join('\n'),
      );
    }

    let stdout = '';
    const exitCode = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 2,
      cwd: repo,
      environment: ambientEnvironmentWithoutInspector({
        TMPDIR: longTmp,
        XDG_CACHE_HOME: cacheDir,
      }),
      report: () => {},
      writeStdout: (bytes) => {
        stdout += new TextDecoder().decode(bytes);
      },
      writeStderr: () => {},
    });
    expect(exitCode).toBe(0);

    const shardTmps = stdout
      .split('\n')
      .filter((line) => line.startsWith('SOCK_SHARD_TMP='))
      .map((line) => line.slice('SOCK_SHARD_TMP='.length).trim());
    expect(shardTmps).toHaveLength(2);
    expect(new Set(shardTmps).size).toBe(2);
    for (const dir of shardTmps) {
      expect(Buffer.byteLength(dir)).toBeLessThanOrEqual(43);
      expect(await stat(dir).catch(() => null)).toBeNull();
    }
  }, 30_000);
});

describe('shard output line buffering', () => {
  test('createShardLineBuffer keeps incomplete lines separate, isolates caller-mutated buffers, bounds long lines and flushes tails', () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const emitted: string[] = [];
    const shard1 = createShardLineBuffer(
      (bytes) => emitted.push(decoder.decode(bytes)),
      16,
    );
    const shard2 = createShardLineBuffer(
      (bytes) => emitted.push(decoder.decode(bytes)),
      16,
    );

    const partial = encoder.encode('bun test v1.4.5');
    shard1.push(partial);
    /* Mutating the caller buffer must not corrupt pending bytes held for shard1. */
    partial.fill(0x21);
    shard2.push(encoder.encode('PLACES=second\n'));
    shard1.push(encoder.encode('\nPLACES=first\n'));
    expect(emitted).toEqual(['PLACES=second\n', 'bun test v1.4.5\nPLACES=first\n']);

    /* An unterminated run reaching maxBytes flushes immediately, including after a newline split. */
    emitted.length = 0;
    shard1.push(encoder.encode(`ok\n${'x'.repeat(16)}`));
    expect(emitted).toEqual(['ok\n', 'x'.repeat(16)]);
    emitted.length = 0;
    shard1.push(encoder.encode('12345678'));
    shard1.push(encoder.encode('90123456'));
    expect(emitted).toEqual(['1234567890123456']);

    /* Empty pushes are ignored; trailing unterminated bytes arrive on flush(). */
    emitted.length = 0;
    shard1.push(new Uint8Array(0));
    shard1.push(encoder.encode('tail'));
    expect(emitted).toEqual([]);
    shard1.flush();
    expect(emitted).toEqual(['tail']);
    shard1.flush();
    expect(emitted).toEqual(['tail']);
  });

  test('concurrent shards never splice split stdout or stderr writes across lines, while a single shard streams immediately', async () => {
    const root = await tempRoot('shard-line-buffer-');
    const repo = path.join(root, 'repo');
    const cacheDir = path.join(root, 'cache');
    await mkdir(repo, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    const bReady = path.join(root, 'b-ready');
    const aPartial = path.join(root, 'a-partial');
    const bDone = path.join(root, 'b-done');
    const releaseA = path.join(root, 'release-a');
    const untilPath = path.resolve(import.meta.dir, '../../../../test/fixtures/until.ts');

    await writeFile(
      path.join(repo, 'a.test.ts'),
      [
        "import { test } from 'bun:test';",
        "import { existsSync, writeFileSync, writeSync } from 'node:fs';",
        `import { until } from ${JSON.stringify(untilPath)};`,
        "test('a', async () => {",
        `  await until(() => existsSync(${JSON.stringify(bReady)}), 10_000, 'bReady');`,
        "  writeSync(1, 'SPLIT_BANNER');",
        "  writeSync(2, 'SPLIT_ERR');",
        `  writeFileSync(${JSON.stringify(aPartial)}, '1');`,
        `  await until(() => existsSync(${JSON.stringify(releaseA)}), 10_000, 'releaseA');`,
        "  writeSync(1, '\\nPLACES=from-a\\n');",
        "  writeSync(2, '_END\\n');",
        '});',
      ].join('\n'),
    );
    await writeFile(
      path.join(repo, 'b.test.ts'),
      [
        "import { test } from 'bun:test';",
        "import { existsSync, writeFileSync, writeSync } from 'node:fs';",
        `import { until } from ${JSON.stringify(untilPath)};`,
        "test('b', async () => {",
        "  writeSync(1, 'PEER_READY\\n');",
        `  await until(() => existsSync(${JSON.stringify(aPartial)}), 10_000, 'aPartial');`,
        "  writeSync(1, 'PLACES=from-b\\n');",
        "  writeSync(2, 'PEER_ERR\\n');",
        "  writeSync(1, 'TRAILING_B');",
        `  writeFileSync(${JSON.stringify(bDone)}, '1');`,
        '});',
      ].join('\n'),
    );

    const outChunks: string[] = [];
    let stdout = '';
    let stderr = '';
    let releaseScheduled = false;
    const maybeReleaseA = () => {
      if (releaseScheduled) return;
      if (!stdout.includes('PLACES=from-b\n') || !stderr.includes('PEER_ERR\n')) return;
      releaseScheduled = true;
      // tolerates: barrier release stops cleanly if the test directory is removed on failure.
      void until(() => Bun.file(bDone).exists(), 10_000, 'bDone')
        .then(() => writeFile(releaseA, '1'))
        .catch(() => undefined);
    };
    const exitCode = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 2,
      cwd: repo,
      environment: ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheDir }),
      report: () => {},
      writeStdout: (bytes) => {
        const text = new TextDecoder().decode(bytes);
        outChunks.push(text);
        stdout += text;
        if (stdout.includes('PEER_READY\n')) {
          // tolerates: idempotent marker written once shard b emits its ready line.
          void writeFile(bReady, '1').catch(() => undefined);
        }
        maybeReleaseA();
      },
      writeStderr: (bytes) => {
        stderr += new TextDecoder().decode(bytes);
        maybeReleaseA();
      },
    });
    expect(exitCode).toBe(0);
    const outLines = stdout.split('\n');
    expect(outLines.filter((line) => line.startsWith('PLACES=')).sort()).toEqual([
      'PLACES=from-a',
      'PLACES=from-b',
    ]);
    expect(outLines).toContain('SPLIT_BANNER');
    expect(outLines[outLines.length - 1]).toBe('TRAILING_B');
    const errLines = stderr.split('\n');
    expect(errLines).toContain('SPLIT_ERR_END');
    expect(errLines).toContain('PEER_ERR');
    /* Every chunk emitted before the trailing flush ends on a newline. */
    for (const chunk of outChunks.slice(0, -1)) expect(chunk.endsWith('\n')).toBe(true);

    /* Control: shards === 1 forwards an unterminated write live without waiting for a newline. */
    const singleRepo = path.join(root, 'single');
    await mkdir(singleRepo, { recursive: true });
    const sawPartial = path.join(root, 'saw-partial');
    await writeFile(
      path.join(singleRepo, 'only.test.ts'),
      [
        "import { test } from 'bun:test';",
        "import { existsSync, writeSync } from 'node:fs';",
        `import { until } from ${JSON.stringify(untilPath)};`,
        "test('only', async () => {",
        "  writeSync(1, 'LIVE_PARTIAL');",
        `  await until(() => existsSync(${JSON.stringify(sawPartial)}), 10_000, 'sawPartial');`,
        "  writeSync(1, '_DONE\\n');",
        '});',
      ].join('\n'),
    );
    let singleStdout = '';
    const singleExit = await runShardedBunTest({
      argv: [process.execPath, 'test', '.'],
      shards: 1,
      cwd: singleRepo,
      environment: ambientEnvironmentWithoutInspector({ XDG_CACHE_HOME: cacheDir }),
      report: () => {},
      writeStdout: (bytes) => {
        singleStdout += new TextDecoder().decode(bytes);
        if (singleStdout.includes('LIVE_PARTIAL')) {
          // tolerates: idempotent marker written once the live partial chunk arrives.
          void writeFile(sawPartial, '1').catch(() => undefined);
        }
      },
      writeStderr: () => {},
    });
    expect(singleExit).toBe(0);
    expect(singleStdout).toContain('LIVE_PARTIAL_DONE\n');
  }, 30_000);
});
