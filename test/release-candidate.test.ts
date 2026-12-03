import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  adoptCandidate,
  checkoutGit,
  PREPARED_CANDIDATE_REF,
  prepareCandidate,
  resolveCandidate,
} from '../packages/sdk/release/src/library/candidate.ts';
import { git } from './fixtures/git.ts';
import { releaseRepository } from './fixtures/release-stage-world.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const repository = async () =>
  await releaseRepository(await tempRoot('release-candidate-'));

/*
 * The proofs of a release take almost all of it, so they judge the tree as it stands: a commit
 * object made from exactly that tree, with the release message, while nothing the operator sees
 * moves. Releasing is then moving the branch to that same commit.
 */
describe('the candidate of a release proved before it is committed', () => {
  test('the candidate is the whole tree on top of HEAD, and HEAD, the branch and the index stay put', async () => {
    const { root, messageFile } = await repository();
    const head = await git(root, 'rev-parse', 'HEAD');
    const staged = await git(root, 'diff', '--cached', '--name-only');
    const candidate = await prepareCandidate(checkoutGit(root), messageFile);

    expect(candidate.committed).toBe(false);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe(staged);
    expect(await git(root, 'rev-parse', PREPARED_CANDIDATE_REF)).toBe(candidate.sha);
    expect(await git(root, 'rev-parse', `${candidate.sha}^`)).toBe(head);
    expect(await git(root, 'show', `${candidate.sha}:package.json`)).toBe(
      '{"version":"1.0.1"}',
    );
    expect(await git(root, 'show', `${candidate.sha}:packages/a/new.ts`)).toBe('new');
    expect(await git(root, 'ls-tree', '-r', '--name-only', candidate.sha)).not.toContain(
      'scratch/ignored.txt',
    );
  });

  test('a release run again is proved against the same commit', async () => {
    const { root, messageFile } = await repository();
    const first = await prepareCandidate(checkoutGit(root), messageFile);
    expect(await prepareCandidate(checkoutGit(root), messageFile)).toEqual(first);
    expect(await resolveCandidate(checkoutGit(root))).toEqual(first);
  });

  test('an edit after the candidate was made leaves the tree without one', async () => {
    const { root, messageFile } = await repository();
    await prepareCandidate(checkoutGit(root), messageFile);
    await writeFile(path.join(root, 'packages/a/a.ts'), '3\n');
    expect(await resolveCandidate(checkoutGit(root))).toBeNull();
    await expect(adoptCandidate(checkoutGit(root))).rejects.toThrow(
      'release-candidate-moved',
    );
  });

  test('an uncommitted tree without a message, or without an author, is refused by name', async () => {
    const { root, messageFile } = await repository();
    await expect(prepareCandidate(checkoutGit(root), undefined)).rejects.toThrow(
      'release-tree-dirty',
    );
    await git(root, 'config', 'user.name', '');
    await git(root, 'config', 'user.email', '');
    await git(root, 'config', 'user.useConfigOnly', 'true');
    await expect(prepareCandidate(checkoutGit(root), messageFile)).rejects.toThrow(
      'release-author-unknown',
    );
    expect(await git(root, 'for-each-ref', PREPARED_CANDIDATE_REF)).toBe('');
  });

  test('adopting moves the branch and the index to the candidate and leaves no file changed', async () => {
    const { root, messageFile } = await repository();
    const candidate = await prepareCandidate(checkoutGit(root), messageFile);
    expect(await adoptCandidate(checkoutGit(root))).toEqual({
      sha: candidate.sha,
      adopted: true,
    });
    expect(await git(root, 'rev-parse', 'main')).toBe(candidate.sha);
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await git(root, 'for-each-ref', PREPARED_CANDIDATE_REF)).toBe('');
    /* A tree that already is HEAD is its own release commit: nothing is written again. */
    expect(await adoptCandidate(checkoutGit(root))).toEqual({
      sha: candidate.sha,
      adopted: false,
    });
    expect(await git(root, 'rev-list', '--count', 'HEAD')).toBe('2');
  });

  /*
   * The branch moves first and the index follows. A release killed between the two leaves HEAD on
   * the candidate with the index one commit behind, which reads as a tree full of staged reverts.
   */
  test('a release killed between the branch and the index is repaired by the next run', async () => {
    const { root, messageFile } = await repository();
    const candidate = await prepareCandidate(checkoutGit(root), messageFile);
    await git(root, 'update-ref', 'refs/heads/main', candidate.sha);
    expect(await git(root, 'diff', '--cached', '--name-only', 'HEAD')).not.toBe('');

    expect(await adoptCandidate(checkoutGit(root))).toEqual({
      sha: candidate.sha,
      adopted: false,
    });
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await git(root, 'for-each-ref', PREPARED_CANDIDATE_REF)).toBe('');
  });
});
