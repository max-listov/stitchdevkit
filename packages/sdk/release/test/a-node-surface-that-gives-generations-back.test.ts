import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  DEFAULT_RETAINED_NODE_SURFACES,
  describeReclaimedNodeSurfaces,
  RetainedNodeSurfacesSchema,
  reclaimNodeSurfaces,
} from '../src/host-apps/generations.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';

/**
 * The installer's own accumulation, and the line that gives it back.
 *
 * Measured on a production node: twenty compiled generations under
 * `/usr/local/lib/stitchdevkit/apps`, 14 GB of them, on a disk standing at 98%.
 * The installer compiled one per install and had no line anywhere that removed
 * one, so growth was unbounded by construction — and a generation grew from
 * 182 MB to 1.3 GB along the way.
 */
const tempRoot = temporaryRoots();

async function library(input: {
  versions: readonly string[];
  current?: string;
  extras?: readonly string[];
}): Promise<string> {
  const root = await tempRoot('devkit-surface-');
  const libraryRoot = path.join(root, 'apps');
  await mkdir(libraryRoot, { recursive: true });
  for (const version of input.versions) {
    const target = path.join(libraryRoot, version);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'apps'), version.repeat(64));
  }
  for (const extra of input.extras ?? []) {
    await mkdir(path.join(libraryRoot, extra), { recursive: true });
  }
  if (input.current) {
    await symlink(
      path.join(libraryRoot, input.current),
      path.join(libraryRoot, 'current'),
    );
  }
  return libraryRoot;
}

async function present(libraryRoot: string): Promise<string[]> {
  return (await readdir(libraryRoot)).sort();
}

describe('a node surface that gives generations back', () => {
  test('twenty generations become the declared number, active among them', async () => {
    const versions = [
      '0.17.20',
      '0.17.23',
      '0.17.24',
      '0.17.25',
      '0.17.26',
      '0.17.27',
      '0.17.28',
      '0.17.30',
      '0.18.9',
      '0.18.10',
      '0.18.11',
      '0.24.0',
      '0.28.0',
      '0.29.0',
      '0.39.0',
      '0.40.0',
      '0.41.0',
      '0.42.0',
      '0.43.0',
    ];
    const libraryRoot = await library({ versions, current: '0.43.0' });
    const reclaimed = await reclaimNodeSurfaces({ libraryRoot });
    expect(reclaimed).toHaveLength(versions.length - DEFAULT_RETAINED_NODE_SURFACES);
    expect(await present(libraryRoot)).toEqual(['0.41.0', '0.42.0', '0.43.0', 'current']);
    /* Every reclaimed generation is named with what it cost. */
    expect(reclaimed.every((one) => one.bytes > 0)).toBe(true);
  });

  test('ordering is by version, never by the string it is spelled with', async () => {
    const libraryRoot = await library({
      versions: ['0.9.0', '0.10.0', '0.11.0', '0.2.0'],
      current: '0.11.0',
    });
    await reclaimNodeSurfaces({ libraryRoot, retain: 2 });
    /* Lexicographically '0.9.0' outranks '0.10.0'; by version it does not. */
    expect(await present(libraryRoot)).toEqual(['0.10.0', '0.11.0', 'current']);
  });

  test('the active generation survives even when it is not the newest', async () => {
    const libraryRoot = await library({
      versions: ['0.1.0', '0.2.0', '0.3.0', '0.4.0'],
      current: '0.1.0',
    });
    await reclaimNodeSurfaces({ libraryRoot, retain: 2 });
    /* Rolled back to the oldest: it is what is running, so it is what is kept. */
    expect(await present(libraryRoot)).toEqual(['0.1.0', '0.4.0', 'current']);
  });

  test('a library with nothing to spare is left exactly as it is', async () => {
    const libraryRoot = await library({
      versions: ['0.1.0', '0.2.0'],
      current: '0.2.0',
    });
    expect(await reclaimNodeSurfaces({ libraryRoot, retain: 3 })).toEqual([]);
    expect(await present(libraryRoot)).toEqual(['0.1.0', '0.2.0', 'current']);
  });

  test('nothing that is not a generation is touched', async () => {
    const libraryRoot = await library({
      versions: ['0.1.0', '0.2.0', '0.3.0', '0.4.0'],
      current: '0.4.0',
      extras: ['scratch', '0.4', 'v0.5.0', '.hidden'],
    });
    await reclaimNodeSurfaces({ libraryRoot, retain: 2 });
    expect(await present(libraryRoot)).toEqual([
      '.hidden',
      '0.3.0',
      '0.4',
      '0.4.0',
      'current',
      'scratch',
      'v0.5.0',
    ]);
  });

  test('a library with no current link keeps the newest generations', async () => {
    const libraryRoot = await library({ versions: ['0.1.0', '0.2.0', '0.3.0'] });
    await reclaimNodeSurfaces({ libraryRoot, retain: 2 });
    expect(await present(libraryRoot)).toEqual(['0.2.0', '0.3.0']);
  });

  test('a library that does not exist is not an error', async () => {
    const root = await tempRoot('devkit-surface-');
    expect(await reclaimNodeSurfaces({ libraryRoot: path.join(root, 'absent') })).toEqual(
      [],
    );
  });

  test('the declared number is bounded and refuses a bound that keeps nothing back', async () => {
    expect(RetainedNodeSurfacesSchema.safeParse(2).success).toBe(true);
    expect(RetainedNodeSurfacesSchema.safeParse(50).success).toBe(true);
    /* One generation is no rollback at all, which is the point of keeping any. */
    for (const value of [0, 1, -1, 51, 2.5]) {
      expect(RetainedNodeSurfacesSchema.safeParse(value).success).toBe(false);
    }
    await expect(
      reclaimNodeSurfaces({ libraryRoot: '/nowhere', retain: 1 }),
    ).rejects.toThrow();
  });

  test('the node declares its own bound and defaults to none declared', () => {
    const declared = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: '/var/lib/example',
      retainedNodeSurfaces: 5,
    });
    expect(declared.retainedNodeSurfaces).toBe(5);
    const historical = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: '/var/lib/example',
    });
    expect(historical.retainedNodeSurfaces).toBeUndefined();
  });

  test('the operator line says how many, how much and which', () => {
    expect(describeReclaimedNodeSurfaces([])).toBe(null);
    const line = describeReclaimedNodeSurfaces([
      { version: '0.17.20', bytes: 190_840_832 },
      { version: '0.18.9', bytes: 190_840_832 },
    ]);
    expect(line).toContain('2 node surface generations');
    expect(line).toContain('364 MB');
    expect(line).toContain('0.17.20, 0.18.9');
    expect(describeReclaimedNodeSurfaces([{ version: '0.1.0', bytes: 1 }])).toContain(
      '1 node surface generation ',
    );
  });
});
