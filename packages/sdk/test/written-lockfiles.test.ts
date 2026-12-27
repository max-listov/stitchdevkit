import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { writtenLockfiles } from '../src/consumer-update/schemas.ts';

const tempRoot = temporaryRoots();

async function consumer(lockfiles: readonly string[]): Promise<string> {
  const root = await tempRoot('devkit-lockfiles-');
  for (const file of lockfiles) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), '');
  }
  return root;
}

/**
 * A Bun workspace keeps one lockfile, at its root.
 *
 * The report counted install roots — which is what the plan knows and not what
 * the tree holds — so an update touching a workspace member reported
 * `2 lockfile(s)` while the second never appeared. A reader who goes looking
 * for it finds nothing, and has no way to tell a miscount from a file the
 * update failed to write.
 */
describe('lockfiles are counted as files, not as install roots', () => {
  test('a workspace member with no lockfile of its own is not counted', async () => {
    const root = await consumer(['bun.lock']);

    expect(
      await writtenLockfiles({
        installRoots: [root, path.join(root, 'packages/hub')],
      }),
    ).toEqual([path.join(root, 'bun.lock')]);
  });

  /* A separate install boundary keeps its own, and that one is counted. */
  test('an install boundary with its own lockfile is counted', async () => {
    const root = await consumer(['bun.lock', 'scripts/release/bun.lock']);

    expect(
      (
        await writtenLockfiles({
          installRoots: [root, path.join(root, 'scripts/release')],
        })
      ).sort(),
    ).toEqual(
      [path.join(root, 'bun.lock'), path.join(root, 'scripts/release/bun.lock')].sort(),
    );
  });

  test('a tree with no lockfile at all reports none', async () => {
    const root = await consumer([]);

    expect(await writtenLockfiles({ installRoots: [root] })).toEqual([]);
  });
});
