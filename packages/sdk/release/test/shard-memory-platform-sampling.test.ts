import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  readShardMemoryProfile,
  sampleShardMemory,
} from '../src/node/bun-test-shard-memory.ts';
import {
  childProcessIds,
  isProcessTreeMemorySupported,
  processTreeResidentBytes,
} from '../src/system/process-tree-memory.ts';

const tempRoot = temporaryRoots();

describe('platform-branched process-tree and shard memory sampling', () => {
  test('darwin samples process trees via ps without reading /proc or spamming sample errors', async () => {
    expect(isProcessTreeMemorySupported('linux')).toBeTrue();
    expect(isProcessTreeMemorySupported('darwin')).toBeTrue();
    expect(isProcessTreeMemorySupported('win32')).toBeFalse();

    const psFixture = [
      '  100     1  10240',
      '  101   100  20480',
      '  102   101   5120',
      '  200     1   4096',
      '  300     1  99999',
    ].join('\n');
    const sums = await processTreeResidentBytes(new Set([100, 200]), {
      platform: 'darwin',
      readPsTable: async () => psFixture,
    });
    expect(sums.get(100)).toBe((10240 + 20480 + 5120) * 1024);
    expect(sums.get(200)).toBe(4096 * 1024);
    expect(sums.has(300)).toBeFalse();
    expect(
      await childProcessIds(100, {
        platform: 'darwin',
        readPsTable: async () => psFixture,
      }),
    ).toEqual([101]);

    const root = await tempRoot('shard-memory-darwin-');
    const file = path.join(root, 'cache', 'profile.json');
    const reports: string[] = [];
    const sampler = sampleShardMemory({
      shards: 1,
      file,
      report: (line) => reports.push(line),
      intervalMs: 10,
      platform: 'darwin',
    });
    sampler.track(1, process.pid);
    const peaks = await sampler.finish(true);
    expect(reports.filter((line) => line.includes('/proc'))).toEqual([]);
    expect(reports.filter((line) => line.includes('shard memory sample failed'))).toEqual(
      [],
    );
    expect(peaks[0]).toBeGreaterThan(0);
    expect((await readShardMemoryProfile(file))?.complete).toBe(true);
  });

  test('unsupported platforms skip sampling cleanly without reading /proc while real sampler errors still report', async () => {
    expect(await childProcessIds(100, { platform: 'win32' })).toEqual([]);
    expect(
      (await processTreeResidentBytes(new Set([100]), { platform: 'win32' })).size,
    ).toBe(0);

    const root = await tempRoot('shard-memory-unsupported-');
    const unsupportedReports: string[] = [];
    const unsupportedSampler = sampleShardMemory({
      shards: 2,
      file: path.join(root, 'cache', 'win32.json'),
      report: (line) => unsupportedReports.push(line),
      intervalMs: 10,
      platform: 'win32',
    });
    unsupportedSampler.track(1, process.pid);
    const unsupportedPeaks = await unsupportedSampler.finish(true);
    expect(unsupportedReports).toEqual([]);
    expect(unsupportedPeaks).toEqual([0, 0]);

    /* Negative control: a real sampler error on a supported platform is still reported. */
    const errorReports: string[] = [];
    const failingSampler = sampleShardMemory({
      shards: 1,
      file: null,
      report: (line) => errorReports.push(line),
      intervalMs: 50,
      readTrees: async () => {
        throw new Error('ps unavailable');
      },
    });
    failingSampler.track(1, 100);
    await until(() => errorReports.length > 0);
    await failingSampler.finish(false);
    expect(errorReports[0]).toContain('shard memory sample failed: ps unavailable');
  });

  test('linux /proc sampling ignores ESRCH for vanished processes while propagating real errors', async () => {
    const esrch = Object.assign(new Error('ESRCH: no such process, read'), {
      code: 'ESRCH',
    });
    const eacces = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });

    /* Positive control: vanished PIDs throwing ESRCH on stat or status are skipped cleanly. */
    const children = await childProcessIds(100, {
      platform: 'linux',
      listPids: async () => ['100', '101', '102'],
      readProcFile: async (file) => {
        if (file === '/proc/102/stat') throw esrch;
        if (file === '/proc/101/stat') return '101 (bun) S 100 100 100';
        return '100 (bun) S 1 1 1';
      },
    });
    expect(children).toEqual([101]);

    const resident = await processTreeResidentBytes(new Set([100]), {
      platform: 'linux',
      listPids: async () => ['100', '101', '102'],
      readProcFile: async (file) => {
        if (file === '/proc/102/stat') throw esrch;
        if (file === '/proc/101/stat') return '101 (bun) S 100 100 100';
        if (file === '/proc/100/stat') return '100 (bun) S 1 1 1';
        if (file === '/proc/101/status') throw esrch;
        if (file === '/proc/100/status') return 'Name:\tbun\nVmRSS:\t  4096 kB\n';
        return null;
      },
    });
    expect(resident.get(100)).toBe(4096 * 1024);

    /* Negative control: non-absence errors such as EACCES still propagate. */
    await expect(
      childProcessIds(100, {
        platform: 'linux',
        listPids: async () => ['100'],
        readProcFile: async () => {
          throw eacces;
        },
      }),
    ).rejects.toThrow('EACCES: permission denied');
  });
});
