import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { canonicalSourceDigest } from '../src/accountability/digests.ts';

const tempRoot = temporaryRoots();

/** The digest as a reader of the files one after another computes it: the standing definition. */
function sequentialDigest(
  entries: ReadonlyArray<{ name: string; bytes: Buffer | string; link: boolean }>,
) {
  const hash = createHash('sha256');
  for (const entry of [...entries].sort((left, right) =>
    left.name < right.name ? -1 : 1,
  )) {
    hash.update(entry.name);
    hash.update('\0');
    hash.update(entry.link ? 'symlink\0' : 'file\0');
    hash.update(entry.bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

test('a tree larger than one read batch digests to what reading its files one by one gives', async () => {
  const root = await tempRoot('source-digest-batches-');
  await requireProcess(['git', 'init', '-q'], root);
  const entries: Array<{ name: string; bytes: Buffer | string; link: boolean }> = [];
  // 150 files: two full batches and a part of a third, with the shapes a tree has.
  for (let index = 0; index < 150; index += 1) {
    const name = `dir-${index % 7}/file-${String(index).padStart(3, '0')}.bin`;
    const bytes =
      index % 11 === 0
        ? Buffer.alloc(0)
        : Buffer.from(
            Array.from({ length: (index * 37) % 4096 }, (_, at) => (at * index) % 251),
          );
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), bytes);
    entries.push({ name, bytes, link: false });
  }
  await symlink('dir-0/file-000.bin', path.join(root, 'link-to-first'));
  entries.push({ name: 'link-to-first', bytes: 'dir-0/file-000.bin', link: true });

  const digest = await canonicalSourceDigest({ root, excludedPaths: [] });
  expect(digest).toBe(sequentialDigest(entries));

  // The digest is a function of the bytes: one byte of one file in the last batch moves it.
  const last = entries.find((entry) => entry.name === 'dir-3/file-143.bin');
  if (!last) throw new Error('fixture file missing');
  await writeFile(
    path.join(root, last.name),
    Buffer.concat([Buffer.from(last.bytes), Buffer.from([1])]),
  );
  expect(await canonicalSourceDigest({ root, excludedPaths: [] })).not.toBe(digest);
});
