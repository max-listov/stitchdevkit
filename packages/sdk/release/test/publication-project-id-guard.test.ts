import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runLibraryRelease } from '../src/library/release.ts';
import {
  type ConductedPublication,
  conductPublication,
} from '../src/publication/conductor.ts';
import { readDeclaredReleaseContent } from '../src/release/content.ts';
import { declaration, manifests, VERSION } from './fixtures/library-declaration.ts';
import { initializeReleaseContentFixture } from './fixtures/release-content.ts';

const tempRoot = temporaryRoots();

async function initLibraryRepo(
  repoRoot: string,
  options: { passport?: unknown; originUrl?: string } = {},
): Promise<string> {
  await mkdir(repoRoot, { recursive: true });
  await git(repoRoot, 'init', '-b', 'main');
  await git(repoRoot, 'config', 'user.name', 'Release Fixture');
  await git(repoRoot, 'config', 'user.email', 'release@example.invalid');
  if (options.originUrl) {
    await git(repoRoot, 'remote', 'add', 'origin', options.originUrl);
  }
  await manifests(repoRoot);
  await writeFile(
    path.join(repoRoot, 'package.json'),
    JSON.stringify({
      name: 'example-lib',
      version: VERSION,
      releaseUnits: [
        {
          id: 'example-lib',
          kind: 'package',
          manifest: 'package.json',
          tagPrefix: 'v',
          changelog: 'CHANGELOG.md',
          shippingPaths: ['packages'],
          targets: ['npm'],
          members: [],
          zeroMajorBreaking: 'minor',
        },
      ],
    }),
  );
  await writeFile(
    path.join(repoRoot, 'CHANGELOG.md'),
    `# Changelog\n\n## ${VERSION} — 2026-12-06\n\nVerify canonical publication project guard behavior.\n\n### Added\n\n- Verify canonical project identity.\n`,
  );
  if (options.passport !== undefined) {
    await writeFile(
      path.join(repoRoot, '.passport.json'),
      JSON.stringify(options.passport),
    );
  }
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', `release ${VERSION}`);
  return (await git(repoRoot, 'rev-parse', 'HEAD')).trim();
}

describe('publication canonical projectId guard', () => {
  test('conductPublication refuses mismatched projectId before stage 1 (both implicit and explicit releaseContent), missing root, symlink passport, and invalid derived projectId', async () => {
    const workspace = await tempRoot('pub-guard-own-');
    const repoRoot = path.join(workspace, 'repo');
    await mkdir(repoRoot, { recursive: true });
    const sha = await initializeReleaseContentFixture(repoRoot);
    const releaseContent = await readDeclaredReleaseContent({
      repositoryRoot: repoRoot,
      sha,
    });

    const basePublication = (projectId: string): ConductedPublication => ({
      identity: { projectId, registry: 'npm', packageName: 'widget' },
      id: crypto.randomUUID(),
      sha,
      version: '1.2.3',
      stages: ['publish'],
      publishStage: 'publish',
      ciUrl: null,
      releaseUrl: null,
      repositoryRoot: repoRoot,
    });

    // Matching projectId ('fixture') passes.
    const okOutcome = await conductPublication({
      publication: basePublication('fixture'),
      stages: [{ name: 'publish', run: async () => {} }],
      journal: async () => null,
      report: () => {},
    });
    expect(okOutcome.state).toBe('verified');

    // Mismatched projectId refuses before stage 1 runs (both reading content and with explicit releaseContent).
    let stagesRun = 0;
    await expect(
      conductPublication({
        publication: basePublication('wrong-key'),
        stages: [
          {
            name: 'publish',
            run: async () => {
              stagesRun += 1;
            },
          },
        ],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');
    expect(stagesRun).toBe(0);

    await expect(
      conductPublication({
        publication: { ...basePublication('wrong-key'), releaseContent },
        stages: [
          {
            name: 'publish',
            run: async () => {
              stagesRun += 1;
            },
          },
        ],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');
    expect(stagesRun).toBe(0);

    // Non-existent repositoryRoot and file-as-repositoryRoot fail closed even when releaseContent is pre-supplied.
    await expect(
      conductPublication({
        publication: {
          ...basePublication('fixture'),
          repositoryRoot: absentPath(workspace, 'missing-repo'),
          releaseContent,
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-source-unavailable');
    const fileNotDir = path.join(workspace, 'not-a-directory.txt');
    await writeFile(fileNotDir, 'plain file\n');
    await expect(
      conductPublication({
        publication: {
          ...basePublication('fixture'),
          repositoryRoot: fileNotDir,
          releaseContent,
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-source-unavailable');

    // Committed .passport.json at `sha` wins even when working tree deletes or rewrites .passport.json (kills deleting committed-SHA path).
    const originalPassportText = await Bun.file(
      path.join(repoRoot, '.passport.json'),
    ).text();
    await rm(path.join(repoRoot, '.passport.json'));
    await expect(
      conductPublication({
        publication: { ...basePublication('wrong-key'), releaseContent },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');
    await writeFile(
      path.join(repoRoot, '.passport.json'),
      JSON.stringify({
        identity: { repositoryId: 'owner/fixture', project: 'wrong-key' },
      }),
    );
    await expect(
      conductPublication({
        publication: { ...basePublication('wrong-key'), releaseContent },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');
    await writeFile(path.join(repoRoot, '.passport.json'), originalPassportText);

    // Order of refusals: release-content-identity-mismatch surfaces before publication-project-id-mismatch.
    if (releaseContent.status !== 'declared') {
      throw new Error('expected declared releaseContent in fixture');
    }
    await expect(
      conductPublication({
        publication: {
          ...basePublication('wrong-key'),
          releaseContent: { ...releaseContent, sha: 'f'.repeat(40) },
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('release-content-identity-mismatch');

    // Committed symlink .passport.json fails closed with exact blob-mode message even after working tree replaces it with a regular file.
    const symlinkRepo = path.join(workspace, 'symlink-repo');
    await mkdir(symlinkRepo, { recursive: true });
    await git(symlinkRepo, 'init', '-b', 'main');
    await git(symlinkRepo, 'config', 'user.name', 'Release Fixture');
    await git(symlinkRepo, 'config', 'user.email', 'release@example.invalid');
    await writeFile(
      path.join(symlinkRepo, 'target.json'),
      JSON.stringify({ identity: { repositoryId: 'owner/symlink-app' } }),
    );
    await symlink('target.json', path.join(symlinkRepo, '.passport.json'));
    await git(symlinkRepo, 'add', '.');
    await git(symlinkRepo, 'commit', '-m', 'add symlink passport');
    const symlinkSha = (await git(symlinkRepo, 'rev-parse', 'HEAD')).trim();
    await rm(path.join(symlinkRepo, '.passport.json'));
    await writeFile(
      path.join(symlinkRepo, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'owner/symlink-app' } }),
    );
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'symlink-app', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha: symlinkSha,
          version: '1.2.3',
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: symlinkRepo,
          releaseContent: {
            status: 'unavailable',
            reason: 'source-not-captured',
          },
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('must be a regular git blob');

    // Invalid SHA (not a 40-hex commit) never passes flags to git and falls back cleanly to working-tree passport.
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'other-app', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha: '--help',
          version: '1.2.3',
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: symlinkRepo,
          releaseContent: {
            status: 'unavailable',
            reason: 'source-not-captured',
          },
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');

    // Invalid derived projectId (uppercase/underscore repository leaf without identity.project) fails closed.
    const invalidLeafRepo = path.join(workspace, 'invalid-leaf-repo');
    await mkdir(invalidLeafRepo, { recursive: true });
    await writeFile(
      path.join(invalidLeafRepo, '.passport.json'),
      JSON.stringify({ identity: { repositoryId: 'owner/Invalid_Name' } }),
    );
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'invalid-name', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha: '1'.repeat(40),
          version: '1.2.3',
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: invalidLeafRepo,
          releaseContent: {
            status: 'unavailable',
            reason: 'source-not-captured',
          },
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-passport-project-invalid');
  });

  test('resolves paired sibling companion passport via source.repositoryId (and origin fallback), rejects conflicts, and allows isolated passport-free public checkouts', async () => {
    const workspace = await tempRoot('pub-guard-companion-');
    const sourceRoot = path.join(workspace, 'widget');
    const companionRoot = path.join(workspace, 'widget-dev');
    const sha = await initLibraryRepo(sourceRoot, {
      originUrl: 'https://github.com/owner/widget.git',
    });

    // 1. Isolated checkout (no own passport and no sibling companion) passes cleanly.
    const isolatedOutcome = await conductPublication({
      publication: {
        identity: { projectId: 'acme-widget', registry: 'npm', packageName: 'widget' },
        id: crypto.randomUUID(),
        sha,
        version: VERSION,
        stages: ['publish'],
        publishStage: 'publish',
        ciUrl: null,
        releaseUrl: null,
        repositoryRoot: sourceRoot,
        repositoryId: 'owner/widget',
      },
      stages: [{ name: 'publish', run: async () => {} }],
      journal: async () => null,
      report: () => {},
    });
    expect(isolatedOutcome.state).toBe('verified');

    // 1b. When commit `sha` has NO .passport.json, an uncommitted working-tree .passport.json with a different project is ignored (no fallback to working tree).
    await writeFile(
      path.join(sourceRoot, '.passport.json'),
      JSON.stringify({
        identity: { repositoryId: 'owner/widget', project: 'uncommitted-other' },
      }),
    );
    const noFallbackOutcome = await conductPublication({
      publication: {
        identity: { projectId: 'acme-widget', registry: 'npm', packageName: 'widget' },
        id: crypto.randomUUID(),
        sha,
        version: VERSION,
        stages: ['publish'],
        publishStage: 'publish',
        ciUrl: null,
        releaseUrl: null,
        repositoryRoot: sourceRoot,
        repositoryId: 'owner/widget',
      },
      stages: [{ name: 'publish', run: async () => {} }],
      journal: async () => null,
      report: () => {},
    });
    expect(noFallbackOutcome.state).toBe('verified');
    await rm(path.join(sourceRoot, '.passport.json'));

    // 2. Add paired sibling companion declaring source.repositoryId = 'owner/widget', project = 'acme-widget'.
    await mkdir(companionRoot, { recursive: true });
    await writeFile(
      path.join(companionRoot, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/widget-dev', project: 'acme-widget' },
        source: { repositoryId: 'owner/widget', policy: 'public-source' },
      }),
    );

    // Matching projectId passes even when publication.repositoryId is omitted (resolved via remote.origin.url).
    const pairedOk = await conductPublication({
      publication: {
        identity: { projectId: 'acme-widget', registry: 'npm', packageName: 'widget' },
        id: crypto.randomUUID(),
        sha,
        version: VERSION,
        stages: ['publish'],
        publishStage: 'publish',
        ciUrl: null,
        releaseUrl: null,
        repositoryRoot: sourceRoot,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      },
      stages: [{ name: 'publish', run: async () => {} }],
      journal: async () => null,
      report: () => {},
    });
    expect(pairedOk.state).toBe('verified');

    // Negative control for singleOriginRepositoryId: omitting publication.repositoryId with unavailable releaseContent still catches mismatched projectId via remote.origin.url.
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'widget', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha,
          version: VERSION,
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: sourceRoot,
          releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');

    // Mismatched projectId ('widget' instead of 'acme-widget') refuses before stage 1.
    let stagesRun = 0;
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'widget', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha,
          version: VERSION,
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: sourceRoot,
          repositoryId: 'owner/widget',
        },
        stages: [
          {
            name: 'publish',
            run: async () => {
              stagesRun += 1;
            },
          },
        ],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-mismatch');
    expect(stagesRun).toBe(0);

    // Conflicting second companion claiming the same source.repositoryId fails closed even when both declare the same projectId (distinct companion repositoryId).
    const secondCompanion = path.join(workspace, 'widget-alt-dev');
    await mkdir(secondCompanion, { recursive: true });
    await writeFile(
      path.join(secondCompanion, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/widget-alt-dev', project: 'acme-widget' },
        source: { repositoryId: 'owner/widget', policy: 'public-source' },
      }),
    );
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'acme-widget', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha,
          version: VERSION,
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: sourceRoot,
          repositoryId: 'owner/widget',
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-project-id-companion-conflict');

    // Companion matching source.repositoryId with invalid identity fails closed with publication-passport-invalid.
    await writeFile(
      path.join(secondCompanion, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/widget-alt-dev', project: 'owner/slash-bad' },
        source: { repositoryId: 'owner/widget', policy: 'public-source' },
      }),
    );
    await expect(
      conductPublication({
        publication: {
          identity: { projectId: 'acme-widget', registry: 'npm', packageName: 'widget' },
          id: crypto.randomUUID(),
          sha,
          version: VERSION,
          stages: ['publish'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
          repositoryRoot: sourceRoot,
          repositoryId: 'owner/widget',
        },
        stages: [{ name: 'publish', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('publication-passport-invalid');
  });

  test('runLibraryRelease refuses projectId drift against own or paired passport before stage 1 and passes when aligned', async () => {
    const workspace = await tempRoot('pub-guard-lib-');
    const ownRepo = path.join(workspace, 'own-lib');
    await initLibraryRepo(ownRepo, {
      passport: {
        schemaVersion: 1,
        identity: { repositoryId: 'owner/example-lib', project: 'acme-lib' },
      },
    });

    const mismatchedStages: string[] = [];
    const mismatched = await runLibraryRelease(declaration(), {
      root: ownRepo,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        mismatchedStages.push(command.join(' '));
        return 0;
      },
    });
    expect(mismatched).toEqual({
      refusal: expect.stringContaining('publication-project-id-mismatch'),
    });
    expect(mismatchedStages).toEqual([]);

    const alignedDecl = {
      ...declaration(),
      journal: { ...declaration().journal, projectId: 'acme-lib' },
    };
    const createTagsOnTagStage =
      (repoRoot: string) => async (command: readonly [string, ...string[]]) => {
        if (command[2] === 'tag') {
          await git(repoRoot, 'tag', `v${VERSION}`);
          await git(repoRoot, 'tag', 'tools-v0.4.0');
        }
        return 0;
      };
    const aligned = await runLibraryRelease(alignedDecl, {
      root: ownRepo,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: createTagsOnTagStage(ownRepo),
    });
    expect(aligned).toMatchObject({ state: 'verified' });

    // Paired public library source (no own .passport.json) next to a -dev companion.
    const pairedWorkspace = await tempRoot('pub-guard-lib-pair-');
    const pairedSource = path.join(pairedWorkspace, 'example-lib');
    const pairedDev = path.join(pairedWorkspace, 'example-lib-dev');
    await initLibraryRepo(pairedSource);
    await mkdir(pairedDev, { recursive: true });
    await writeFile(
      path.join(pairedDev, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/example-lib-dev', project: 'acme-lib' },
        source: { repositoryId: 'owner/example-lib', policy: 'public-source' },
      }),
    );

    const pairedMismatchStages: string[] = [];
    const pairedMismatch = await runLibraryRelease(declaration(), {
      root: pairedSource,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: async (command) => {
        pairedMismatchStages.push(command.join(' '));
        return 0;
      },
    });
    expect(pairedMismatch).toEqual({
      refusal: expect.stringContaining('publication-project-id-mismatch'),
    });
    expect(pairedMismatchStages).toEqual([]);

    const pairedAligned = await runLibraryRelease(alignedDecl, {
      root: pairedSource,
      version: VERSION,
      journal: async () => null,
      report: () => {},
      run: createTagsOnTagStage(pairedSource),
    });
    expect(pairedAligned).toMatchObject({ state: 'verified' });
  });
});
