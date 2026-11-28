import { afterEach, describe, expect, test } from 'bun:test';
import { stat, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { isPm2Rotation } from '../src/epochs/log-file-safety.ts';
import { collectLogInventory } from '../src/epochs/log-files.ts';
import { executeReset, previewReset } from '../src/epochs/reset.ts';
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
});
