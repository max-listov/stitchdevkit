import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { measureReleaseTree } from '../src/engine/release-retention-inventory.ts';

/*
 * The inventory now reads and hashes a directory's leaves a batch at a time
 * (79 thousand entries: 52 s → 11 s from a cold cache). Its digest is evidence
 * that is compared across runs and versions, so the batching must not move it.
 * The value below was produced by the one-file-at-a-time implementation this
 * replaced, on this exact tree; a directory with more entries than one batch
 * crosses the batch boundary.
 */

const SEQUENTIAL_DIGEST =
  '60efa7ce7136bbb7983b79be45ef9dcb9b6ae98bbd1a12da99a2cdf3aecf788e';

const tempRoot = temporaryRoots();

async function fixedTree(): Promise<string> {
  const root = await tempRoot('inventory-batches-');
  await mkdir(path.join(root, 'a/b'), { recursive: true });
  await mkdir(path.join(root, 'many'), { recursive: true });
  await mkdir(path.join(root, 'c'), { recursive: true });
  await writeFile(path.join(root, 'a/one.txt'), 'one');
  await writeFile(path.join(root, 'a/b/two.txt'), 'two two');
  for (let index = 0; index < 70; index += 1)
    await writeFile(
      path.join(root, 'many', `f${String(index).padStart(2, '0')}`),
      `x${index}`,
    );
  await writeFile(path.join(root, 'c/z'), '');
  await symlink('../a/one.txt', path.join(root, 'c/link'));
  for (const dir of ['', 'a', 'a/b', 'many', 'c'])
    await chmod(path.join(root, dir), 0o755);
  const files = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await files(target);
      else if (entry.isFile()) await chmod(target, 0o644);
    }
  };
  await files(root);
  return root;
}

describe('an inventory read in batches keeps its digest', () => {
  test('the digest equals the one the sequential walk wrote', async () => {
    const inventory = await measureReleaseTree(await fixedTree(), 'strict');
    expect(inventory.digest).toBe(SEQUENTIAL_DIGEST);
    /* The root, four directories, two files under a/, seventy, and c/z with its link. */
    expect(inventory.entries).toBe(1 + 4 + 2 + 70 + 2);
  });

  test('negative control: one changed byte deep in a batch moves the digest', async () => {
    const root = await fixedTree();
    await writeFile(path.join(root, 'many/f45'), 'y45');
    expect((await measureReleaseTree(root, 'strict')).digest).not.toBe(SEQUENTIAL_DIGEST);
  });
});
