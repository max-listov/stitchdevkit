import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  formatWaveUsage,
  measuredWave,
  runScopeUsage,
  type ScopeUsageReader,
} from '../scripts/gate-wave-usage.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const SCOPE = '/dev.slice/dev-workload.slice/devkit-run-0123456789ab.scope';

test('the CPU and anonymous memory are read only inside a run scope, and an unreadable one is not zero', async () => {
  const root = await tempRoot('gate-wave-usage-');
  await mkdir(path.join(root, SCOPE), { recursive: true });
  await writeFile(
    path.join(root, SCOPE, 'cpu.stat'),
    'usage_usec 612345678\nuser_usec 500000000\nsystem_usec 112345678\n',
  );
  await writeFile(
    path.join(root, SCOPE, 'memory.stat'),
    'anon 3382706176\nfile 2147483648\nanon_thp 0\n',
  );
  const inside = runScopeUsage(SCOPE, root);
  expect(await inside.cpuSeconds()).toBe(612.345678);
  /* `anon`, not `anon_thp` nor `file`: page cache is what the scope gives back under pressure. */
  expect(await inside.anonBytes()).toBe(3_382_706_176);
  /* The controls: a cgroup that is not a run scope, no cgroup, and a scope whose files are missing. */
  for (const reader of [
    runScopeUsage('/user.slice/user-1000.slice/session-3.scope', root),
    runScopeUsage(null, root),
    runScopeUsage('/dev.slice/dev-workload.slice/devkit-run-aaaaaaaaaaaa.scope', root),
  ]) {
    expect(await reader.cpuSeconds()).toBeNull();
    expect(await reader.anonBytes()).toBeNull();
  }
});

function scripted(cpu: (number | null)[], anon: (number | null)[]): ScopeUsageReader {
  return {
    cpuSeconds: async () => cpu.shift() ?? null,
    anonBytes: async () => anon.shift() ?? null,
  };
}

function clock(step: number): () => number {
  let tick = 0;
  return () => {
    tick += step;
    return tick;
  };
}

test('a wave is charged the CPU between its start and its end, and the largest anonymous memory sampled in it', async () => {
  /* The interval outlives the wave, so the samples are the one at its start and the one at its end. */
  const measured = await measuredWave({
    stages: ['a', 'b'],
    reader: scripted([100, 460], [2 * 1024 ** 3, 3 * 1024 ** 3]),
    now: clock(60_000),
    run: async () => 'ran',
    intervalMs: 3_600_000,
  });
  expect(measured.value).toBe('ran');
  expect(measured.usage).toEqual({
    stages: ['a', 'b'],
    seconds: 60,
    cpuSeconds: 360,
    anonPeakBytes: 3 * 1024 ** 3,
  });
  /* A reading that is missing at either end leaves the wave's CPU unmeasured rather than partial. */
  const unread = await measuredWave({
    stages: ['c'],
    reader: scripted([null, 50], [null, null]),
    now: clock(1_000),
    run: async () => 0,
    intervalMs: 3_600_000,
  });
  expect(unread.usage.cpuSeconds).toBeNull();
  expect(unread.usage.anonPeakBytes).toBeNull();
});

test('a wave that throws stops its sampling and travels as its error', async () => {
  let samples = 0;
  const reader: ScopeUsageReader = {
    cpuSeconds: async () => 1,
    anonBytes: async () => {
      samples += 1;
      return 1;
    },
  };
  await expect(
    measuredWave({
      stages: ['a'],
      reader,
      now: clock(1),
      run: async () => {
        throw new Error('wave failed');
      },
      intervalMs: 3_600_000,
    }),
  ).rejects.toThrow('wave failed');
  expect(samples).toBe(1);
});

test('each wave line names its stages, its average busy cores against the run, and its anonymous peak', () => {
  const lines = formatWaveUsage(
    [
      {
        stages: ['test'],
        seconds: 400,
        cpuSeconds: 3800,
        anonPeakBytes: 5.5 * 1024 ** 3,
      },
      {
        stages: ['test:runtime-generations', 'test:native'],
        seconds: 170,
        cpuSeconds: null,
        anonPeakBytes: null,
      },
    ],
    12,
  );
  expect(lines[0]).toContain('cpu 3800.0s = 9.50 of 12 cores');
  expect(lines[0]).toContain('anon peak 5.50 GiB');
  expect(lines[0]).toContain('(test)');
  expect(lines[1]).toContain('cpu not measured here');
  expect(lines[1]).toContain('anon not measured here');
  expect(lines[1]).toContain('(test:runtime-generations, test:native)');
  expect(
    formatWaveUsage(
      [{ stages: ['a'], seconds: 2, cpuSeconds: 3, anonPeakBytes: 0 }],
      null,
    )[0],
  ).toContain('cpu 3.0s = 1.50 cores');
});
