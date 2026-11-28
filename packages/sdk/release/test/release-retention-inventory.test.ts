import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  measureReleaseTree,
  releaseRetentionInventoryFailureCode,
} from '../src/engine/release-retention-inventory.ts';

const tempRoot = temporaryRoots();

async function mutateDirectoryUntilStopped(
  directory: string,
  running: () => boolean,
): Promise<void> {
  let sequence = 0;
  while (running()) {
    const target = path.join(directory, `runtime-${sequence}`);
    await writeFile(target, String(sequence));
    sequence += 1;
    // sleeps: yields between churn writes while the inventory is being read.
    await Bun.sleep(0);
  }
}

describe('release retention tree inventory', () => {
  test('binds identity to bytes but never to mtime alone', async () => {
    const root = await tempRoot('devkit-content-inventory-');
    const target = path.join(root, 'same-size.txt');
    await writeFile(target, 'alpha');
    const original = await measureReleaseTree(root);
    await utimes(target, new Date('2020-01-01T00:00:00.000Z'), new Date());
    const touched = await measureReleaseTree(root);
    expect(touched.digest).toBe(original.digest);
    await writeFile(target, 'bravo');
    const substituted = await measureReleaseTree(root);
    expect(substituted.logicalBytes).toBe(original.logicalBytes);
    expect(substituted.digest).not.toBe(original.digest);
  });

  test('records live pinned tree churn without converting it into a path authority', async () => {
    const root = await tempRoot('devkit-live-retention-inventory-');
    const cache = path.join(root, 'runtime-cache');
    await mkdir(cache);
    for (let index = 0; index < 2_000; index += 1) {
      await writeFile(path.join(cache, `sealed-${index}`), 'x');
    }
    let running = true;
    const mutation = mutateDirectoryUntilStopped(cache, () => running);
    try {
      const inventory = await measureReleaseTree(root, 'live-pinned');
      expect(inventory.status).toBe('live-tree-churn');
      expect(inventory.entries).toBeGreaterThan(0);
      expect(inventory.bytes).toBeGreaterThan(0);
    } finally {
      running = false;
      await mutation;
    }
  });

  test('keeps the same concurrent mutation fail-closed for a deletion candidate', async () => {
    const root = await tempRoot('devkit-strict-retention-inventory-');
    const cache = path.join(root, 'runtime-cache');
    await mkdir(cache);
    for (let index = 0; index < 2_000; index += 1) {
      await writeFile(path.join(cache, `sealed-${index}`), 'x');
    }
    let running = true;
    const mutation = mutateDirectoryUntilStopped(cache, () => running);
    try {
      const error = await measureReleaseTree(root, 'strict').catch((cause) => cause);
      expect(releaseRetentionInventoryFailureCode(error)).toBe(
        'tree-changed-during-inventory',
      );
    } finally {
      running = false;
      await mutation;
    }
  });
});

describe('which root a measurement will accept', () => {
  test('a tree reached through a symlinked parent measures as itself', async () => {
    const root = await tempRoot('devkit-retention-root-');
    const parent = path.join(root, 'real-parent');
    const real = path.join(parent, 'tree');
    await mkdir(path.join(real, 'releases'), { recursive: true });
    await writeFile(path.join(real, 'releases', 'artifact'), 'bytes');
    const viaLink = path.join(root, 'link-parent');
    await symlink(parent, viaLink);

    const direct = await measureReleaseTree(real);
    /*
     * The same tree named through a link above it. On macOS this is not an
     * exotic case: every temporary directory is reached through `/var`, which is
     * a link to `/private/var`, and refusing it refused the platform.
     */
    const through = await measureReleaseTree(path.join(viaLink, 'tree'));
    expect(through.digest).toBe(direct.digest);
    expect(through.logicalBytes).toBe(direct.logicalBytes);
  });

  test('a root that is itself a symlink stays refused by name', async () => {
    const root = await tempRoot('devkit-retention-root-');
    const real = path.join(root, 'real');
    await mkdir(real, { recursive: true });
    const link = path.join(root, 'link');
    await symlink(real, link);
    await expect(measureReleaseTree(link)).rejects.toThrow('root-ambiguous');
  });
});
