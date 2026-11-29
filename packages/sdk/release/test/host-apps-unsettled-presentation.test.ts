import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import {
  readHostAppsPresentationAsset,
  readHostAppsPresentations,
} from '../src/host-apps/presentation.ts';
import { createHostAppsCpuSampler } from '../src/host-apps/row-projection.ts';
import { createHostAppsSnapshotReader } from '../src/host-apps/snapshot.ts';
import {
  createPresentationNodeFixture,
  PNG,
  sha256,
} from './fixtures/host-apps-presentation.ts';

function stubDriver(): HostAppsDriver {
  return {
    observe: async () => {
      throw new Error('unexpected systemd observe in fixture');
    },
    restart: async () => {},
    journal: async () => ({ status: 'unavailable' }),
    proveBoot: async () => true,
    start: async () => {},
    probe: async () => true,
  };
}

function sampler() {
  return createHostAppsCpuSampler({
    nowMs: () => Date.now(),
    maxSampleIntervalMs: 60_000,
  });
}

describe('host-apps presentation fallback on unsettled inventory', () => {
  test('preserves application avatar in snapshot and asset reader when active inventory is unsettled', async () => {
    const fixture = await createPresentationNodeFixture({
      version: 1,
      asset: 'assets/avatar.png',
    });
    const assetFile = path.join(fixture.releaseRoot, 'assets', 'avatar.png');
    await mkdir(path.dirname(assetFile), { recursive: true });
    await writeFile(assetFile, PNG);

    const runtimeRoot = path.dirname(path.dirname(fixture.releaseRoot));
    const releaseSha = path.basename(fixture.releaseRoot);
    await symlink(path.join('releases', releaseSha), path.join(runtimeRoot, 'current'));

    /* Corrupt the active runtime manifest index so inventory.status !== 'ok' (unsettled/degraded). */
    const activeIndexFile = path.join(
      runtimeRoot,
      'state',
      'runtime',
      'manifests',
      'active.json',
    );
    await writeFile(activeIndexFile, '{not-valid-json');

    const reader = createHostAppsSnapshotReader({
      catalogFile: fixture.catalogFile,
      now: () => new Date('2026-11-29T10:00:00.000Z'),
      driver: stubDriver(),
      pm2Observer: undefined,
      readUptimeSeconds: async () => 120,
      cpu: sampler(),
      certificates: undefined,
    });

    const snapshot = await reader();
    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.rows).toHaveLength(1);
    const row = snapshot.rows[0];
    expect(row?.releaseSha).toBe('0'.repeat(40));
    expect(row?.presentation?.asset).toEqual({
      status: 'available',
      sha256: sha256(PNG),
      bytes: PNG.length,
      mediaType: 'image/png',
    });

    /* Asset byte reader must also resolve the same sha256 when inventory is unsettled. */
    const presentations = await readHostAppsPresentations(fixture.catalogFile);
    const fetched = await readHostAppsPresentationAsset(presentations, sha256(PNG));
    expect(fetched.status).toBe('resolved');

    /* Negative control: removing the avatar file reports unavailable instead of faking available. */
    await rm(assetFile);
    const afterRemoval = await reader();
    expect(afterRemoval.rows[0]?.presentation?.asset).toEqual({
      status: 'unavailable',
      reason: 'asset-missing',
    });
  });

  test('returns null presentation when passport declares no avatar even on unsettled inventory', async () => {
    const fixture = await createPresentationNodeFixture(undefined);
    const runtimeRoot = path.dirname(path.dirname(fixture.releaseRoot));
    await writeFile(
      path.join(runtimeRoot, 'state', 'runtime', 'manifests', 'active.json'),
      '{not-valid-json',
    );
    const reader = createHostAppsSnapshotReader({
      catalogFile: fixture.catalogFile,
      now: () => new Date('2026-11-29T10:00:00.000Z'),
      driver: stubDriver(),
      pm2Observer: undefined,
      readUptimeSeconds: async () => 120,
      cpu: sampler(),
      certificates: undefined,
    });
    const snapshot = await reader();
    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.rows[0]?.presentation).toBeUndefined();
  });
});
