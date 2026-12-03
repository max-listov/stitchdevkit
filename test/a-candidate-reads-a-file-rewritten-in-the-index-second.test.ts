import { expect, test } from 'bun:test';
import { utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  checkoutGit,
  workingTreeTree,
} from '../packages/sdk/release/src/library/candidate.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * Git rehashes an entry whose file is not older than the index ("racily clean"). The candidate
 * tree is computed in a copy of the operator's index; a copy stamped with the time it was made
 * made a same-size rewrite in the index's second look settled, and the candidate kept the old bytes.
 */
test('a same-size rewrite in the second the index was written is in the candidate tree', async () => {
  const root = await tempRoot('devkit-racy-candidate-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  const file = path.join(root, 'a.ts');
  /* One second for the add, the rewrite and the index, as a rewrite right after `git add`. */
  const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
  await writeFile(file, '1\n');
  await utimes(file, second, second);
  await git(root, 'add', 'a.ts');
  await git(root, 'commit', '-m', 'chore(repo): start');
  await writeFile(file, '2\n');
  await utimes(file, second, second);
  await utimes(path.join(root, '.git/index'), second, second);

  const tree = await workingTreeTree(checkoutGit(root));
  expect(await git(root, 'cat-file', '-p', `${tree}:a.ts`)).toBe('2');
});
