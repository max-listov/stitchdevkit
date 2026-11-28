import { expect, test } from 'bun:test';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  readStagedContentDigest,
  stagedContentDigest,
} from '../src/runner/local-check-index-content.ts';

const tempRoot = temporaryRoots();

async function repository() {
  const root = await tempRoot('review-buffer-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'buffer@example.invalid');
  await git(root, 'config', 'user.name', 'Buffer');
  await writeFile(path.join(root, 'a.txt'), 'a\n');
  await writeFile(path.join(root, 'b.txt'), 'b\n');
  await git(root, 'add', 'a.txt', 'b.txt');
  await git(root, 'commit', '-m', 'start');
  const index = path.join(root, '.git/index');
  const digest = () => readStagedContentDigest(index, 20);
  return { root, index, digest };
}

test('a git status that rewrites the stat cache changes the bytes of the index and not what is staged', async () => {
  const { root, index, digest } = await repository();
  const before = { bytes: await readFile(index), digest: digest() };
  const later = new Date(Date.now() + 5_000);
  await utimes(path.join(root, 'a.txt'), later, later);
  await requireProcess(['git', 'status', '--porcelain'], root, {
    environmentWith: { GIT_OPTIONAL_LOCKS: '0' },
  });
  expect(await readFile(index)).toEqual(before.bytes);
  expect(digest()).toBe(before.digest);
  await requireProcess(['git', 'status', '--porcelain'], root, {
    environmentWith: { GIT_OPTIONAL_LOCKS: '1' },
  });
  expect(await readFile(index)).not.toEqual(before.bytes);
  expect(digest()).toBe(before.digest);
});

test('adding, unstaging and marking intent to add each change what is staged', async () => {
  const { root, digest } = await repository();
  const start = digest();
  await writeFile(path.join(root, 'a.txt'), 'changed\n');
  await git(root, 'add', 'a.txt');
  const added = digest();
  expect(added).not.toBe(start);
  await git(root, 'reset', '-q', 'a.txt');
  expect(digest()).toBe(start);
  await writeFile(path.join(root, 'c.txt'), 'c\n');
  await git(root, 'add', '-N', 'c.txt');
  expect(digest()).not.toBe(start);
});

test('index versions 2, 3 and 4 of the same staged content have one digest', async () => {
  const { root, index, digest } = await repository();
  await git(root, 'update-index', '--index-version', '2');
  const v2 = digest();
  await git(root, 'update-index', '--index-version', '3');
  expect(digest()).toBe(v2);
  await git(root, 'update-index', '--index-version', '4');
  expect((await readFile(index)).readUInt32BE(4)).toBe(4);
  expect(digest()).toBe(v2);
});

test('a split index and a file that is not an index are refused by name', async () => {
  const { root, index, digest } = await repository();
  expect(() => stagedContentDigest(new TextEncoder().encode('not an index'), 20)).toThrow(
    'local-check-index-unreadable',
  );
  await git(root, 'update-index', '--split-index');
  expect(() => readStagedContentDigest(index, 20)).toThrow(
    'local-check-index-split-unsupported',
  );
  await git(root, 'update-index', '--no-split-index');
  expect(digest()).not.toBeNull();
});
