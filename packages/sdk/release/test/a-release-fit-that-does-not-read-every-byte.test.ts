import { describe, expect, test } from 'bun:test';
import { chmod, link, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { measureReleaseTree } from '../src/engine/release-retention-inventory.ts';
import { measureReleaseTreeFootprint } from '../src/engine/release-tree-footprint.ts';

/*
 * The capacity check before a candidate walked the serving release with the
 * retention inventory, which reads every file to hash it. On a consumer node
 * that was two and a half to four minutes of a release for a number `lstat`
 * already holds. The footprint answers from metadata; these tests hold it to
 * the inventory's byte arithmetic, so the faster answer is the same answer.
 */

const tempRoot = temporaryRoots();

async function scratch(): Promise<string> {
  const root = await tempRoot('release-footprint-');
  return root;
}

describe('the release fit measures size without reading content', () => {
  test('bytes equal the inventory across hardlinks, shared inodes and symlinks', async () => {
    const outside = await scratch();
    const tree = path.join(outside, 'release');
    await mkdir(path.join(tree, 'node_modules/pkg/deep'), { recursive: true });
    await writeFile(path.join(tree, 'index.js'), 'x'.repeat(10_000));
    await writeFile(path.join(tree, 'node_modules/pkg/deep/a.js'), 'y'.repeat(3_333));
    /* Two names inside the root for one inode: counted once. */
    await link(path.join(tree, 'index.js'), path.join(tree, 'node_modules/pkg/same.js'));
    /* An inode also named outside the root is shared, not reclaimable. */
    await writeFile(path.join(outside, 'cache.bin'), 'z'.repeat(7_777));
    await link(
      path.join(outside, 'cache.bin'),
      path.join(tree, 'node_modules/pkg/cached.bin'),
    );
    await symlink('../index.js', path.join(tree, 'node_modules/link.js'));
    await writeFile(path.join(tree, 'empty'), '');
    await chmod(path.join(tree, 'empty'), 0o600);

    const inventory = await measureReleaseTree(tree, 'strict');
    const footprint = await measureReleaseTreeFootprint(tree);
    expect(footprint.bytes).toBe(inventory.bytes);
    expect(footprint.entries).toBe(inventory.entries);
    expect(footprint.status).toBe('measured');
    /* Negative control: the shared inode really is excluded, not merely equal by luck. */
    expect(footprint.bytes).toBe(10_000 + 3_333 + '../index.js'.length);
  });

  test('a file that is not readable still counts, because nothing is read', async () => {
    const tree = await scratch();
    await writeFile(path.join(tree, 'sealed'), 's'.repeat(512));
    await chmod(path.join(tree, 'sealed'), 0o000);
    const footprint = await measureReleaseTreeFootprint(tree);
    expect(footprint.bytes).toBe(512);
  });

  test('a root that is itself a link is refused, as the inventory refuses it', async () => {
    const outside = await scratch();
    await mkdir(path.join(outside, 'real'));
    await symlink(path.join(outside, 'real'), path.join(outside, 'alias'));
    await expect(
      measureReleaseTreeFootprint(path.join(outside, 'alias')),
    ).rejects.toThrow('root-ambiguous');
  });

  test('a wide tree is counted completely', async () => {
    const tree = await scratch();
    for (let directory = 0; directory < 20; directory += 1) {
      const parent = path.join(tree, `d${directory}`);
      await mkdir(parent);
      await Promise.all(
        Array.from({ length: 150 }, (_, file) =>
          writeFile(path.join(parent, `f${file}`), 'w'.repeat(file)),
        ),
      );
    }
    const inventory = await measureReleaseTree(tree, 'strict');
    const footprint = await measureReleaseTreeFootprint(tree);
    expect(footprint.entries).toBe(1 + 20 + 20 * 150);
    expect(footprint.bytes).toBe(inventory.bytes);
  });
});
