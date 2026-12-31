import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import {
  type AutoShardBudgetInput,
  computeAutoShardCount,
  describeAutoShardDecision,
  resolveAutoShardCount,
  type ShardMemoryNeed,
  shardMemoryNeed,
} from '../src/node/bun-test-shard-count.ts';
import {
  readShardMemoryProfile,
  sampleShardMemory,
  shardMemoryProfilePath,
} from '../src/node/bun-test-shard-memory.ts';
import { runShardedBunTest } from '../src/node/bun-test-shards.ts';
import { resolveBunTestTimingsCachePath } from '../src/node/bun-test-timings.ts';
import { parseRunArguments, RUN_USAGE } from '../src/node/run-place-args.ts';
import { formatShardReentryArgs } from '../src/node/run-shard-args.ts';
import { procStatProcessGroup, procStatusResidentBytes } from '../src/system/proc-fs.ts';
import { processTreeMemoryBytes } from '../src/system/process-tree-memory.ts';

const tempRoot = temporaryRoots();

/** The node of the case: a 9216 MiB envelope and eight cores of CPU budget. */
const NODE: Omit<AutoShardBudgetInput, 'shardMemory'> = {
  cpuPercent: 800,
  memoryLimitMb: 9_216,
  availableParallelism: 16,
  concurrentRuns: 1,
  waveConcurrency: 1,
};

describe('--shards auto counts what a shard weighs', () => {
  test('a 9216 MiB envelope no longer starts eight shards nobody measured', () => {
    const assumed = shardMemoryNeed({ profile: null });
    expect(assumed).toEqual({ mb: 2_048, source: 'assumed' });
    expect(computeAutoShardCount({ ...NODE, shardMemory: assumed })).toBe(4);
    /* Control: the weight the count used to assume (384 MiB) fills all eight places. */
    expect(
      computeAutoShardCount({ ...NODE, shardMemory: { mb: 384, source: 'declared' } }),
    ).toBe(8);
  });

  test('the heaviest measured shard sizes the run, so a shard that starts compilers weighs in', () => {
    const units = shardMemoryNeed({
      profile: { version: 1, shards: 3, shardPeakMb: [700, 820, 760], complete: true },
    });
    expect(units).toEqual({ mb: 1_025, source: 'measured' });
    expect(computeAutoShardCount({ ...NODE, shardMemory: units })).toBe(8);

    const withCompilers = shardMemoryNeed({
      profile: { version: 1, shards: 3, shardPeakMb: [700, 6_900, 760], complete: true },
    });
    expect(withCompilers.mb).toBe(8_625);
    expect(computeAutoShardCount({ ...NODE, shardMemory: withCompilers })).toBe(1);
  });

  test('a measured run that did not finish makes the next one smaller than it was', () => {
    const killed = shardMemoryNeed({
      profile: {
        version: 1,
        shards: 8,
        shardPeakMb: Array(8).fill(1_000),
        complete: false,
      },
    });
    expect(killed).toEqual({ mb: 1_250, source: 'measured-unfinished', belowShards: 8 });
    /* Memory alone would admit seven of 1250 MiB; the unfinished run of eight caps it at seven too. */
    expect(computeAutoShardCount({ ...NODE, shardMemory: killed })).toBe(7);
    const smallKilled = shardMemoryNeed({
      profile: { version: 1, shards: 3, shardPeakMb: [30, 30, 30], complete: false },
    });
    /* A peak below what a test process weighs on its own is taken at that floor. */
    expect(smallKilled.mb).toBe(256);
    expect(computeAutoShardCount({ ...NODE, shardMemory: smallKilled })).toBe(2);
  });

  test('a declared weight is taken as declared', () => {
    expect(
      shardMemoryNeed({
        declaredMb: 3_000,
        profile: { version: 1, shards: 2, shardPeakMb: [100, 100], complete: true },
      }),
    ).toEqual({ mb: 3_000, source: 'declared' });
  });

  test('CPU, queue concurrentRuns and DEVKIT_WAVE_CONCURRENCY still bound it', async () => {
    const light: ShardMemoryNeed = { mb: 256, source: 'declared' };
    expect(
      computeAutoShardCount({
        ...NODE,
        cpuPercent: 400,
        memoryLimitMb: 8192,
        shardMemory: light,
      }),
    ).toBe(4);
    const unbounded = {
      ...NODE,
      cpuPercent: null,
      memoryLimitMb: null,
      availableParallelism: 18,
    };
    expect(computeAutoShardCount({ ...unbounded, shardMemory: light })).toBe(8);
    expect(
      computeAutoShardCount({ ...unbounded, concurrentRuns: 2, shardMemory: light }),
    ).toBe(4);
    expect(
      computeAutoShardCount({ ...unbounded, waveConcurrency: 4, shardMemory: light }),
    ).toBe(2);

    const resolved = await resolveAutoShardCount({
      held: {
        unit: 'devkit-run-0123456789ab.scope',
        manager: 'system',
        scratchBytes: 1024,
        cpuPercent: 800,
      },
      requestedMemoryMb: 3072,
      grantedMemoryMb: 4096,
      shardMemory: { mb: 300, source: 'declared' },
      readCgroupMemoryLimitMb: async () => 1536,
      environment: { DEVKIT_WAVE_CONCURRENCY: '2' },
      availableParallelism: 16,
    });
    expect(resolved).toEqual({
      shards: 2,
      memoryLimitMb: 1536,
      shardMemory: { mb: 300, source: 'declared' },
      testFiles: null,
    });
    expect(describeAutoShardDecision(resolved)).toBe(
      '→ shards: 2 (envelope 1536 MiB, per shard 300 MiB declared)',
    );
    expect(
      describeAutoShardDecision({
        shards: 7,
        memoryLimitMb: 9_216,
        shardMemory: { mb: 1_250, source: 'measured-unfinished', belowShards: 8 },
        testFiles: null,
      }),
    ).toBe(
      '→ shards: 7 (envelope 9216 MiB, per shard 1250 MiB measured by the last run, which did not finish, fewer than its 8)',
    );
  });
});

describe('--shard-memory-mb declares what a shard weighs', () => {
  test('is taken with --shards auto, carried into the scope, and refused without it', () => {
    expect(RUN_USAGE).toContain('[--shard-memory-mb <mib>]');
    const parsed = parseRunArguments([
      '--label',
      'suite',
      '--kind',
      'test',
      '--shards',
      'auto',
      '--shard-memory-mb',
      '3000',
      '--',
      'bun',
      'test',
    ]);
    expect(parsed.shardMemoryMb).toBe(3000);
    expect(
      formatShardReentryArgs({
        label: 'suite',
        kind: 'test',
        shards: 'auto',
        shardMemoryMb: 3000,
        argv: ['bun', 'test'],
      }),
    ).toEqual([
      '--label',
      'suite',
      '--kind',
      'test',
      '--shards',
      'auto',
      '--shard-memory-mb',
      '3000',
      '--',
      'bun',
      'test',
    ]);
    expect(() =>
      parseRunArguments([
        '--label',
        'suite',
        '--kind',
        'test',
        '--shards',
        '4',
        '--shard-memory-mb',
        '3000',
        '--',
        'bun',
        'test',
      ]),
    ).toThrow('--shard-memory-mb sizes --shards auto');
    expect(() =>
      parseRunArguments([
        '--label',
        's',
        '--kind',
        'test',
        '--shard-memory-mb',
        '0',
        '--',
        'bun',
        'test',
      ]),
    ).toThrow('--shard-memory-mb and --compiler-memory-mb are whole numbers of MiB');
  });
});

describe('shard memory is measured while the shards run', () => {
  test('a shard is measured with the children it started in a process group of their own', async () => {
    /* A shell whose child leaves for a session and group of its own, as a test's install does.
     * The shell stays in the runner's group (`detached: false`), so its group is not its pid, and it
     * writes the child's pid down so the test stops the child too: the child left every group it knows. */
    const pidFile = path.join(await tempRoot('shard-tree-'), 'child.pid');
    const shell = spawnUnderTest(
      ['/bin/sh', '-c', 'setsid sleep 60 & echo $! > "$1"; wait', 'sh', pidFile],
      {
        stdout: 'ignore',
        stderr: 'ignore',
        detached: false,
      },
    );
    await until(async () => /^\d+\n$/.test((await readTextOrNull(pidFile)) ?? ''));
    const child = Number(((await readTextOrNull(pidFile)) ?? '').trim());
    try {
      const own = async () =>
        procStatusResidentBytes(
          (await readTextOrNull(`/proc/${shell.pid}/status`)) ?? '',
        ) ?? 0;
      await until(
        async () =>
          ((await processTreeMemoryBytes(new Set([shell.pid]))).get(shell.pid) ?? 0) >
          (await own()),
      );
      const tree =
        (await processTreeMemoryBytes(new Set([shell.pid]))).get(shell.pid) ?? 0;
      expect(tree).toBeGreaterThan(await own());
      /* Control: the shell's own process group does not hold the child that left it. */
      const stat = (await readTextOrNull(`/proc/${shell.pid}/stat`)) ?? '';
      expect(Number(procStatProcessGroup(stat))).not.toBe(shell.pid);
      expect((await processTreeMemoryBytes(new Set([-7]))).size).toBe(0);
    } finally {
      if (Number.isInteger(child) && child > 0) {
        // tolerates: the child already gone, which is what this stop wants.
        try {
          process.kill(child, 'SIGKILL');
        } catch {}
      }
      await stopProcessGroup(shell);
      shell.kill('SIGKILL');
      await shell.exited;
    }
  });

  test('the profile is written as peaks grow, unfinished, and complete at the end', async () => {
    const root = await tempRoot('shard-memory-');
    const file = path.join(root, 'cache', 'profile.json');
    let reading = 100 * 1_048_576;
    const sampler = sampleShardMemory({
      shards: 2,
      file,
      report: () => {},
      intervalMs: 5,
      readTrees: async (groups) => {
        reading += 50 * 1_048_576;
        return new Map(
          [...groups].map((group) => [group, group === 11 ? reading : 1_048_576]),
        );
      },
    });
    sampler.track(1, 11);
    sampler.track(2, 22);
    await until(async () => (await readShardMemoryProfile(file))?.complete === false);
    const unfinished = await readShardMemoryProfile(file);
    expect(unfinished?.shards).toBe(2);
    expect(unfinished?.shardPeakMb[1]).toBe(1);
    sampler.untrack(1);
    const peaks = await sampler.finish(true);
    const complete = await readShardMemoryProfile(file);
    expect(complete).toEqual({
      version: 1,
      shards: 2,
      shardPeakMb: peaks,
      complete: true,
    });
    expect(peaks[0]).toBeGreaterThan(100);
    /* A later `finally` that saw no results does not turn the finished run into an unfinished one. */
    await sampler.finish(false);
    expect((await readShardMemoryProfile(file))?.complete).toBe(true);
  });

  test('a sharded run says its decision and leaves a measured profile the next run reads', async () => {
    const root = await tempRoot('shard-auto-');
    const project = path.join(root, 'project');
    const cache = path.join(root, 'cache');
    for (const name of ['a', 'b', 'c'])
      await Bun.write(
        path.join(project, `${name}.test.ts`),
        [
          "import { expect, test } from 'bun:test';",
          `test('${name}', async () => {`,
          '  // sleeps: the shard lives past one sampling interval, so it is read while it runs.',
          '  await Bun.sleep(1_500);',
          '  expect(1).toBe(1);',
          '});',
          '',
        ].join('\n'),
      );
    const argv: [string, ...string[]] = ['bun', 'test', '.'];
    const run = async () => {
      const lines: string[] = [];
      const exitCode = await runShardedBunTest({
        argv,
        shards: 'auto',
        cwd: project,
        environment: {
          declared: {
            PATH: Bun.env.PATH ?? '/usr/bin:/bin',
            HOME: root,
            XDG_CACHE_HOME: cache,
          },
        },
        report: (line) => lines.push(line),
        writeStdout: () => {},
        writeStderr: () => {},
      });
      return { exitCode, lines };
    };
    const first = await run();
    expect(first.exitCode).toBe(0);
    expect(first.lines.find((line) => line.startsWith('→ shards: '))).toContain(
      'assumed until a run measures it',
    );
    const timings = await resolveBunTestTimingsCachePath({
      cwd: project,
      environment: { XDG_CACHE_HOME: cache },
    });
    if (timings === null)
      throw new Error('the timings cache of the case resolved to none');
    const profile = await readShardMemoryProfile(shardMemoryProfilePath(timings, argv));
    expect(profile?.complete).toBe(true);
    expect(Math.max(...(profile?.shardPeakMb ?? [0]))).toBeGreaterThan(0);

    const second = await run();
    expect(second.exitCode).toBe(0);
    expect(second.lines.find((line) => line.startsWith('→ shards: '))).toContain(
      'measured by the last run',
    );
    /* Control: another selection of files is another profile, which nothing has measured. */
    expect(shardMemoryProfilePath(timings, ['bun', 'test', 'a.test.ts'])).not.toBe(
      shardMemoryProfilePath(timings, argv),
    );
    await writeFile(shardMemoryProfilePath(timings, argv), 'not json');
    const third = await run();
    expect(third.lines.find((line) => line.startsWith('→ shards: '))).toContain(
      'assumed',
    );
    expect(await readFile(shardMemoryProfilePath(timings, argv), 'utf8')).toContain(
      '"complete":true',
    );
  });
});

describe('the shards of a run share its compiler places', () => {
  test('every shard is given one places directory of the run, unless the run already names one', async () => {
    const root = await tempRoot('shard-places-');
    const project = path.join(root, 'project');
    for (const name of ['a', 'b'])
      await Bun.write(
        path.join(project, `${name}.test.ts`),
        `import { test } from 'bun:test';\ntest('${name}', () => console.log('PLACES=' + (process.env.DEVKIT_COMPILER_SLOTS ?? '')));\n`,
      );
    const run = async (named: Record<string, string>) => {
      let stdout = '';
      const exitCode = await runShardedBunTest({
        argv: ['bun', 'test', '.'],
        shards: 2,
        cwd: project,
        environment: {
          declared: {
            PATH: Bun.env.PATH ?? '/usr/bin:/bin',
            HOME: root,
            XDG_CACHE_HOME: root,
            ...named,
          },
        },
        report: () => {},
        writeStdout: (bytes) => {
          stdout += new TextDecoder().decode(bytes);
        },
        writeStderr: () => {},
      });
      const places = stdout
        .split('\n')
        .filter((line) => line.startsWith('PLACES='))
        .map((line) => line.slice('PLACES='.length).trim());
      return { exitCode, places };
    };
    const shared = await run({});
    expect(shared.exitCode).toBe(0);
    expect(shared.places).toHaveLength(2);
    expect(new Set(shared.places).size).toBe(1);
    expect(shared.places[0]).toEndWith('/places');
    /* Control: a run that names its places keeps them; the shards do not get a second set. */
    const ownPlaces = path.join(root, 'the-run-places');
    const kept = await run({ DEVKIT_COMPILER_SLOTS: ownPlaces });
    expect(kept).toEqual({ exitCode: 0, places: [ownPlaces, ownPlaces] });
  });
});
