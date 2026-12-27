import { describe, expect, test } from 'bun:test';
import { git } from '../../../../test/fixtures/git.ts';
import {
  answeredCommands,
  realCommands,
  releaseRepository,
  stageContext,
  startsWith,
} from '../../../../test/fixtures/release-stage-world.ts';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { checkoutGit, prepareCandidate } from '../src/library/candidate.ts';
import type { LibraryReleaseDeclaration } from '../src/library/contract.ts';
import { runLibraryStage } from '../src/library/release.ts';
import {
  checkout,
  declaration,
  fresh,
  manifests,
  stale,
  VERSION,
} from './fixtures/library-declaration.ts';

const tempRoot = temporaryRoots();

describe('nothing proves a release but what it declares, and nothing proves it without them', () => {
  /** A release repository whose candidate is committed, with the manifests of both tags. */
  async function committed() {
    const world = await releaseRepository(await tempRoot('library-release-'));
    await manifests(world.root);
    await prepareCandidate(checkoutGit(world.root), world.messageFile);
    await runLibraryStage(
      declaration(),
      stageContext(world.root, realCommands(world.root).commands, VERSION),
      'commit',
    );
    return world;
  }
  const runs = (root: string, conclusion: string) =>
    realCommands(root, (argv) =>
      startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/workflows/')
        ? {
            stdout: JSON.stringify({
              total_count: 1,
              workflow_runs: [
                {
                  id: 70,
                  head_sha: requireProcessSync(['git', 'rev-parse', 'HEAD'], root).trim(),
                  status: 'completed',
                  conclusion,
                },
              ],
            }),
          }
        : undefined,
    );

  test('one green proof of two is not enough: the tag asks for every proof, and nothing is tagged', async () => {
    const { root } = await committed();
    const tag = (receipt: typeof fresh, conclusion: string) =>
      runLibraryStage(
        declaration({ receipt }),
        stageContext(root, runs(root, conclusion).commands, VERSION),
        'tag',
      );
    await expect(tag(stale, 'success')).rejects.toThrow('release-gates-stale');
    await expect(tag(fresh, 'failure')).rejects.toThrow('release-ci-red: ci.yml run 70');
    expect(await git(root, 'tag', '-l')).toBe('v1.0.0');
    await tag(fresh, 'success');
    const head = await git(root, 'rev-parse', 'HEAD');
    for (const name of ['v1.2.0', 'tools-v0.4.0'])
      expect(await git(root, 'rev-parse', `${name}^{commit}`)).toBe(head);
    expect(
      await git(
        root,
        'for-each-ref',
        '--format=%(contents:subject)',
        'refs/tags/tools-v0.4.0',
      ),
    ).toBe('example tools-v0.4.0');
  });

  for (const moved of ['v1.2.0', 'tools-v0.4.0']) {
    test(`a tag of the run that names another commit refuses the release with nothing tagged (${moved})`, async () => {
      const { root } = await committed();
      const other = moved === 'v1.2.0' ? 'tools-v0.4.0' : 'v1.2.0';
      const tag = () =>
        runLibraryStage(
          declaration(),
          stageContext(root, runs(root, 'success').commands, VERSION),
          'tag',
        );
      await git(root, 'tag', '-a', moved, '-m', 'early', 'HEAD^');
      await expect(tag()).rejects.toThrow(`release-tag-stale: ${moved} names`);
      await git(root, 'push', '--quiet', 'origin', moved);
      await expect(tag()).rejects.toThrow(`release-tag-moved: ${moved} is published`);
      expect(await git(root, 'tag', '-l', other)).toBe('');
    });
  }

  test('the branch and every tag leave together: one tag moved after tagging, and nothing leaves', async () => {
    const { root, origin } = await committed();
    const ctx = stageContext(root, runs(root, 'success').commands, VERSION);
    await runLibraryStage(declaration(), ctx, 'tag');
    const before = await git(origin, 'rev-parse', 'refs/heads/main');
    await git(root, 'tag', '-f', '-a', 'tools-v0.4.0', '-m', 'moved', 'HEAD^');
    await expect(
      runLibraryStage(declaration(), ctx, 'push', { verifyOrigin: async () => {} }),
    ).rejects.toThrow('product-version-tag-moved: refs/tags/tools-v0.4.0');
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(before);
    expect(await git(origin, 'tag', '-l')).toBe('v1.0.0');
    await git(
      root,
      'tag',
      '-f',
      '-a',
      'tools-v0.4.0',
      '-m',
      'example tools-v0.4.0',
      'HEAD',
    );
    await runLibraryStage(declaration(), ctx, 'push', { verifyOrigin: async () => {} });
    const head = await git(root, 'rev-parse', 'HEAD');
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
    for (const name of ['v1.2.0', 'tools-v0.4.0'])
      expect(await git(origin, 'rev-parse', `refs/tags/${name}^{commit}`)).toBe(head);
  });

  test('an origin that already holds one tag of the run at another object takes none of the push', async () => {
    const { root, origin } = await committed();
    const ctx = stageContext(root, runs(root, 'success').commands, VERSION);
    await runLibraryStage(declaration(), ctx, 'tag');
    const before = await git(origin, 'rev-parse', 'refs/heads/main');
    /* Someone else published the tools tag first, on the previous commit. */
    await git(root, 'push', '--quiet', 'origin', `${before}:refs/tags/tools-v0.4.0`);
    await expect(
      runLibraryStage(declaration(), ctx, 'push', { verifyOrigin: async () => {} }),
    ).rejects.toThrow('product-version-git-failed: git push');
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(before);
    expect(await git(origin, 'tag', '-l', 'v1.2.0')).toBe('');
    expect(await git(origin, 'rev-parse', 'refs/tags/tools-v0.4.0')).toBe(before);
  });
});

describe('npm publishes from the run the push of each tag started', () => {
  test('a run of the branch on the same commit is not the run of the tag', async () => {
    const root = await checkout();
    const sha = 'c'.repeat(40);
    const pushed: LibraryReleaseDeclaration = {
      ...declaration(),
      assets: {
        builtOn: 'workflow',
        signer: { kind: 'none' },
        archives: { kind: 'release-asset' },
      },
      githubRelease: { order: 'npm-first' },
      npm: { kind: 'tag-push', workflow: 'release.yml' },
    };
    const stage = answeredCommands((argv) => {
      if (startsWith(argv, 'git', 'rev-parse')) return { stdout: sha };
      if (
        startsWith(argv, 'gh', 'api') &&
        (argv[2] ?? '').includes('/actions/workflows/')
      )
        return {
          stdout: JSON.stringify({
            total_count: 3,
            workflow_runs: [
              {
                id: 90,
                head_sha: sha,
                head_branch: 'main',
                event: 'push',
                status: 'completed',
                conclusion: 'failure',
              },
              {
                id: 91,
                head_sha: sha,
                head_branch: 'v1.2.0',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
              {
                id: 92,
                head_sha: sha,
                head_branch: 'tools-v0.4.0',
                event: 'push',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
        };
      return undefined;
    });
    const said: string[] = [];
    await runLibraryStage(
      pushed,
      { ...stageContext(root, stage.commands, VERSION), say: (line) => said.push(line) },
      'npm',
      { published: async () => false },
    );
    expect(said.filter((line) => line.startsWith('✓ npm: release.yml on'))).toEqual([
      '✓ npm: release.yml on v1.2.0 published example-lib@1.2.0, @example/client@0.9.0',
      '✓ npm: release.yml on tools-v0.4.0 published example-tools@0.4.0',
    ]);
    const listed = stage.asked.filter(
      (argv) =>
        startsWith(argv, 'gh', 'api') && (argv[2] ?? '').includes('/actions/workflows/'),
    );
    expect(
      listed.every(
        (argv) =>
          (argv[2] ?? '').includes('/actions/workflows/release.yml/runs?') &&
          (argv[2] ?? '').includes('event=push'),
      ),
    ).toBe(true);
  });
});
