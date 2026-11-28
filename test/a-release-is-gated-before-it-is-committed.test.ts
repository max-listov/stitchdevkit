import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runRelease } from '../scripts/release.ts';
import {
  adoptPreparedCandidate,
  checkoutGit,
  PREPARED_CANDIDATE_REF,
  readPreparedCandidate,
  resolveReleaseCandidate,
} from '../scripts/release-candidate.ts';
import { assertCandidateFit } from '../scripts/release-transaction/candidate-preflight.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

const MESSAGE = `chore(release): bump the suite to 1.0.1

- Gate the uncommitted tree as the candidate of the release.
`;

/** A repository tagged v1.0.0 at its first commit, with the release of 1.0.1 left uncommitted. */
async function repositoryWithUncommittedRelease(): Promise<string> {
  const root = await tempRoot('devkit-prepared-candidate-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await mkdir(path.join(root, 'packages/a'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.0"}\n');
  await writeFile(path.join(root, 'packages/a/a.ts'), '1\n');
  await writeFile(path.join(root, '.gitignore'), 'scratch/\n');
  await git(root, 'add', '--all');
  await git(root, 'commit', '-m', 'chore(repo): start the suite at 1.0.0');
  await git(root, 'tag', '-a', 'v1.0.0', '-m', '1.0.0');
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.1"}\n');
  await git(root, 'add', 'package.json');
  await writeFile(path.join(root, 'packages/a/a.ts'), '2\n');
  await writeFile(path.join(root, 'packages/a/new.ts'), 'new\n');
  await mkdir(path.join(root, 'scratch'));
  await writeFile(path.join(root, 'scratch/ignored.txt'), 'never released\n');
  await writeFile(path.join(root, '..', `${path.basename(root)}.msg`), MESSAGE);
  return root;
}

const messageFile = (root: string) => path.join(root, '..', `${path.basename(root)}.msg`);

async function prepare(root: string): Promise<string> {
  const candidate = await resolveReleaseCandidate(checkoutGit(root), {
    gatesOnly: true,
    messageFile: messageFile(root),
  });
  if ('refusal' in candidate) throw new Error(candidate.refusal);
  return candidate.candidateSha;
}

describe('a release gated before it is committed', () => {
  test('a release git cannot name an author for is refused by name, and nothing is pinned', async () => {
    const root = await repositoryWithUncommittedRelease();
    /* An empty name in the repository's own config hides whatever identity the account holds. */
    await git(root, 'config', 'user.name', '');
    const candidate = await resolveReleaseCandidate(checkoutGit(root), {
      gatesOnly: true,
      messageFile: messageFile(root),
    });
    expect(candidate).toEqual({
      refusal: expect.stringMatching(
        /^release-author-unknown: git has no author identity for the release commit; set git config user\.name and user\.email/,
      ),
    });
    expect(await readPreparedCandidate(checkoutGit(root))).toBeNull();
  });

  test('a release commit git refuses for another reason is a refusal too, not a thrown error', async () => {
    const root = await repositoryWithUncommittedRelease();
    const candidate = await resolveReleaseCandidate(checkoutGit(root), {
      gatesOnly: true,
      messageFile: path.join(root, '..', 'no-such-message.txt'),
    });
    expect(candidate).toEqual({
      refusal: expect.stringMatching(
        /^release-candidate-commit-failed: the release commit could not be made on top of [0-9a-f]{12}: git commit-tree /,
      ),
    });
    expect(await readPreparedCandidate(checkoutGit(root))).toBeNull();
  });

  test('the candidate is the working tree on top of HEAD, and nothing the operator sees moves', async () => {
    const root = await repositoryWithUncommittedRelease();
    const head = await git(root, 'rev-parse', 'HEAD');
    const staged = await git(root, 'diff', '--cached', '--name-only');
    const status = await git(root, 'status', '--porcelain');
    const sha = await prepare(root);
    expect(sha).not.toBe(head);
    expect(await git(root, 'show', '--no-patch', '--format=%P', sha)).toBe(head);
    expect(await git(root, 'show', `${sha}:packages/a/new.ts`)).toBe('new');
    expect(await git(root, 'show', `${sha}:package.json`)).toBe('{"version":"1.0.1"}');
    expect(await git(root, 'ls-tree', '-r', '--name-only', sha)).not.toContain('scratch');
    expect(await git(root, 'show', '--no-patch', '--format=%B', sha)).toBe(
      MESSAGE.trim(),
    );
    expect(await git(root, 'rev-parse', PREPARED_CANDIDATE_REF)).toBe(sha);
    /* HEAD, the index the operator staged and the working tree are as they were. */
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe(staged);
    expect(await git(root, 'status', '--porcelain')).toBe(status);
  });

  test('an uncommitted tree is gated only with the message its commit will carry', async () => {
    const root = await repositoryWithUncommittedRelease();
    expect(await resolveReleaseCandidate(checkoutGit(root), { gatesOnly: true })).toEqual(
      {
        refusal:
          'release-tree-dirty: gate an uncommitted tree with --gates-only --message <file> --work-items <file>, the message the release commit will carry and the tasks it carries',
      },
    );
    expect(await readPreparedCandidate(checkoutGit(root))).toBeNull();
  });

  test('the release adopts the gated commit itself, so the sealed candidate is the one gated', async () => {
    const root = await repositoryWithUncommittedRelease();
    const sha = await prepare(root);
    const ran: string[] = [];
    const outcome = await runRelease({
      version: '1.0.1',
      root,
      run: async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
    });
    expect(outcome).toMatchObject({ status: 'released' });
    expect(ran[0]).toBe(`bun scripts/release-candidate.ts adopt ${sha}`);
    expect(ran[1]).toBe(
      `sudo -n --preserve-env=DEVKIT_RELEASE_CALLERS bun scripts/release-seal.ts ${sha} 1.0.1`,
    );
    await adoptPreparedCandidate(checkoutGit(root), sha);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(sha);
    expect(await git(root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    /* What was released is neither staged nor unstaged any more; the ignored file stays. */
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await Bun.file(path.join(root, 'scratch/ignored.txt')).exists()).toBe(true);
    expect(await readPreparedCandidate(checkoutGit(root))).toBeNull();
  });

  test('an edit after the gates refuses the release and the adoption: the tree is gated again', async () => {
    const root = await repositoryWithUncommittedRelease();
    const sha = await prepare(root);
    await writeFile(path.join(root, 'packages/a/a.ts'), '3\n');
    const ran: string[] = [];
    expect(
      await runRelease({
        version: '1.0.1',
        root,
        run: async (command) => {
          ran.push(command.join(' '));
          return 0;
        },
      }),
    ).toEqual({
      refusal:
        'release-candidate-moved: the tree or HEAD changed after the prepared candidate was gated; gate it again with --gates-only --message <file> --work-items <file>',
    });
    expect(ran).toEqual([]);
    const head = await git(root, 'rev-parse', 'HEAD');
    await expect(adoptPreparedCandidate(checkoutGit(root), sha)).rejects.toThrow(
      'release-candidate-moved',
    );
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('the transaction admits a prepared candidate only to gate it', () => {
  const run = (root: string) => async (argv: string[]) => git(root, ...argv.slice(1));
  const profile = (root: string, candidateSha: string) => ({
    candidateSha,
    version: '1.0.1',
    repositoryRoot: root,
  });

  test('gating admits the pinned child of HEAD; publishing it before adoption is refused', async () => {
    const root = await repositoryWithUncommittedRelease();
    const sha = await prepare(root);
    await assertCandidateFit(profile(root, sha), run(root), { gatesOnly: true });
    await expect(assertCandidateFit(profile(root, sha), run(root))).rejects.toThrow(
      'Sealed candidate is not what is checked out',
    );
  });

  test('a child of HEAD that is not the pinned candidate is refused even for gating', async () => {
    const root = await repositoryWithUncommittedRelease();
    const sha = await prepare(root);
    await git(root, 'update-ref', '-d', PREPARED_CANDIDATE_REF, sha);
    await expect(
      assertCandidateFit(profile(root, sha), run(root), { gatesOnly: true }),
    ).rejects.toThrow('Sealed candidate is not what is checked out');
  });

  test('the commit rules are asked of the prepared candidate before its gates', async () => {
    const root = await repositoryWithUncommittedRelease();
    await writeFile(messageFile(root), 'tweak things\n');
    const sha = await prepare(root);
    await expect(
      assertCandidateFit(profile(root, sha), run(root), { gatesOnly: true }),
    ).rejects.toThrow(/release-commit-discipline[\s\S]*\[commit-subject-format\]/);
  });
});
