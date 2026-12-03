import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { LogFile, LogInventory } from '../src/epochs/baseline-contract.ts';
import { isPm2Rotation } from '../src/epochs/log-file-safety.ts';
import { collectLogInventory } from '../src/epochs/log-files.ts';
import { executeReset, previewReset } from '../src/epochs/reset.ts';
import { readEpochWindow } from '../src/epochs/window.ts';
import { windowSources } from '../src/epochs/window-sources.ts';
import { createEpochHost, type EpochHost } from './epochs-host-fixture.ts';

let fixture: EpochHost | null = null;
afterEach(() => {
  fixture = null;
});

describe('pm2-logrotate compressed rotations', () => {
  test('the name rule accepts <stem>__*<ext>.gz and nothing that only resembles it', () => {
    const active = '/var/app/state/logs/api-out.log';
    expect(isPm2Rotation('api-out__2026-09-30.log', active)).toBeTrue();
    expect(isPm2Rotation('api-out__2026-09-30.log.gz', active)).toBeTrue();
    expect(isPm2Rotation('api-out__2026-09-30.log.gz.bak', active)).toBeFalse();
    expect(isPm2Rotation('api-out__2026-09-30.txt.gz', active)).toBeFalse();
    expect(isPm2Rotation('api-out__.log.gz', active)).toBeFalse();
    expect(isPm2Rotation('api-out-neighbour.log.gz', active)).toBeFalse();
    expect(isPm2Rotation('api-error__2026-09-30.log.gz', active)).toBeFalse();
  });

  test('they are listed, read by the window and removed by a reset; decoys are not', async () => {
    fixture = await createEpochHost();
    const f = fixture;
    const compressed = f.file('api-out__2026-09-29.log.gz');
    const combinedCompressed = f.file('api-combined__2026-09-29.log.gz');
    await writeFile(compressed, gzipSync('old line\n'));
    await writeFile(combinedCompressed, gzipSync('old line\n'));
    await writeFile(f.file('api-out__2026-09-29.log.gz.bak'), 'decoy');
    await writeFile(f.file('api-out-neighbour.log.gz'), 'decoy');

    const inventory = await collectLogInventory(f.host());
    const listed = new Map(inventory.files.map((file) => [file.path, file]));
    expect(listed.get(compressed)).toMatchObject({
      kind: 'pm2-rotation',
      action: 'remove',
    });
    expect(listed.has(f.file('api-out__2026-09-29.log.gz.bak'))).toBeFalse();
    expect(listed.has(f.file('api-out-neighbour.log.gz'))).toBeFalse();

    const app = windowSources(inventory).find((source) => source.id === 'sample-api');
    expect(app?.files).toContain(compressed);
    /* PM2's combined file repeats stdout and stderr, so neither it nor its rotations are read. */
    expect(app?.files).not.toContain(f.file('api-combined.log'));
    expect(app?.files).not.toContain(combinedCompressed);

    const { digest } = await previewReset(f.host());
    const outcome = await executeReset(f.host(), { digest });
    expect(outcome.status).toBe('complete');
    expect(await stat(compressed).catch(() => null)).toBeNull();
    expect(await stat(f.file('api-out-neighbour.log.gz'))).toBeTruthy();
  });

  test('combined exclusion applies only to pm2-rotation of the same origin and directory, retaining same-basename rotations elsewhere', async () => {
    fixture = await createEpochHost();
    const f = fixture;
    const epochStart = '2026-10-01T00:00:00.000Z';
    const windowFrom = '2026-10-04T00:00:00.000Z';
    const to = '2026-10-06T00:00:00.000Z';
    const mtime = new Date('2026-10-05T12:00:00.000Z');
    const writeDated = async (filePath: string, content: string) => {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content);
      await utimes(filePath, mtime, mtime);
      const info = await stat(filePath);
      return {
        path: filePath,
        dev: info.dev,
        ino: info.ino,
        uid: info.uid,
        gid: info.gid,
        mode: info.mode & 0o777,
        bytes: info.size,
      };
    };

    const apiOut = await writeDated(
      f.file('api-out.log'),
      '2026-10-02T10:00:00.000Z: info api healthy\n',
    );
    const apiErr = await writeDated(
      f.file('api-error.log'),
      '2026-10-04T06:00:00.000Z: ERROR single counted failure\n',
    );
    const apiCombined = await writeDated(
      f.file('api-combined.log'),
      '2026-10-04T06:00:00.000Z: ERROR single counted failure\n',
    );
    const apiCombinedRotation = await writeDated(
      f.file('api-combined__2026-10-04.log'),
      '2026-10-04T06:00:00.000Z: ERROR single counted failure\n',
    );
    const otherOriginSameBasename = await writeDated(
      path.join(f.logDirectory, 'other-origin', 'api-combined__2026-10-04.log'),
      '2026-10-05T12:00:00.000Z: ERROR foreign origin failure\n',
    );
    const sameOriginOtherDir = await writeDated(
      path.join(f.logDirectory, 'archive', 'api-combined__2026-10-04.log'),
      '2026-10-05T18:00:00.000Z: ERROR sibling dir failure\n',
    );

    const makeFile = (
      facts: Awaited<ReturnType<typeof writeDated>>,
      kind: LogFile['kind'],
      origin: string,
    ): LogFile => ({
      ...facts,
      kind,
      action: 'read-only',
      origin,
    });

    const baseInventory: LogInventory = {
      sources: [
        { origin: 'sample-api', kind: 'app' },
        { origin: 'extra-worker', kind: 'app' },
      ],
      files: [
        makeFile(apiOut, 'pm2-out', 'sample-api'),
        makeFile(apiErr, 'pm2-error', 'sample-api'),
        makeFile(apiCombined, 'pm2-combined', 'sample-api'),
        makeFile(apiCombinedRotation, 'pm2-rotation', 'sample-api'),
      ],
      unavailable: [],
      blocked: [],
    };

    const baseSources = windowSources(baseInventory);
    const sampleApiSource = baseSources.find((s) => s.id === 'sample-api');
    expect(sampleApiSource?.files).toEqual([apiOut.path, apiErr.path]);
    if (!sampleApiSource) throw new Error('expected sample-api source');
    const baseWindow = await readEpochWindow({
      epochStart,
      windowFrom,
      to,
      sources: [sampleApiSource],
    });
    expect(baseWindow.sources[0]?.signatures[0]?.countInEpoch).toBe(1);
    expect(baseWindow.daysClean).toBe(1.8);

    const withOtherOrigin: LogInventory = {
      ...baseInventory,
      files: [
        ...baseInventory.files,
        makeFile(otherOriginSameBasename, 'extra-rotation', 'extra-worker'),
      ],
    };
    const otherOriginSources = windowSources(withOtherOrigin);
    expect(otherOriginSources.find((s) => s.id === 'extra-worker')?.files).toEqual([
      otherOriginSameBasename.path,
    ]);
    const otherOriginWindow = await readEpochWindow({
      epochStart,
      windowFrom,
      to,
      sources: otherOriginSources,
    });
    expect(otherOriginWindow.daysClean).toBe(0.5);

    const withOtherDir: LogInventory = {
      ...baseInventory,
      sources: [{ origin: 'sample-api', kind: 'app' }],
      files: [
        ...baseInventory.files,
        makeFile(sameOriginOtherDir, 'pm2-rotation', 'sample-api'),
      ],
    };
    const otherDirSources = windowSources(withOtherDir);
    expect(otherDirSources.find((s) => s.id === 'sample-api')?.files).toContain(
      sameOriginOtherDir.path,
    );
    const otherDirWindow = await readEpochWindow({
      epochStart,
      windowFrom,
      to,
      sources: otherDirSources,
    });
    expect(otherDirWindow.daysClean).toBe(0.3);
  });
});
