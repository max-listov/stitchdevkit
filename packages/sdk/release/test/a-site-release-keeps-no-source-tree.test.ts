import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import {
  releaseTreeRequirements,
  sparseReleaseTree,
} from '../src/engine/release-tree.ts';
import { boundStaticSiteRelease } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { staticSiteArtifactFor, staticSiteFixture } from './fixtures/static-site.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/** A commit of the receiving fixture that carries what a real repository does beside its site. */
async function commitWithSources(
  fixture: Awaited<ReturnType<typeof staticSiteFixture>>['fixture'],
  name: string,
): Promise<string> {
  await mkdir(path.join(fixture.publisherRoot, 'docs/backlog'), { recursive: true });
  await writeFile(path.join(fixture.publisherRoot, 'AGENTS.md'), `# ${name}\n`);
  await writeFile(
    path.join(fixture.publisherRoot, 'docs/backlog/private.md'),
    `${name}: a private note\n`,
  );
  await writeFile(path.join(fixture.publisherRoot, `src-${name}.ts`), 'export {};\n');
  await git(fixture.publisherRoot, 'add', '.');
  await git(fixture.publisherRoot, 'commit', '-m', name);
  await git(fixture.publisherRoot, 'push', 'origin', 'main');
  return git(fixture.publisherRoot, 'rev-parse', 'HEAD');
}

/** The site as the producer delivers it, at a directory of this test's own. */
async function artifactFor(receiver: ReleaseOptions): Promise<string> {
  return staticSiteArtifactFor(
    receiver,
    path.join(await tempRoot('devkit-site-artifact-'), 'artifact'),
  );
}

/*
 * A site built where it is released reaches the node as files, and the release of it used to be a
 * whole checkout of its repository beside them — the documentation, the backlog and the sources
 * of a private repository, on the server, read by nobody. The release keeps what the node reads.
 */
test('a release from an artifact that runs nothing keeps only the files the node reads', async () => {
  const site = await staticSiteFixture();
  const sha = await commitWithSources(site.fixture, 'one');
  const options = ReleaseOptionsSchema.parse({ ...site.options, sha });
  const delivered = ReleaseOptionsSchema.parse({
    ...options,
    releaseArtifact: await artifactFor(options),
  });
  await runRelease(delivered);

  const layout = createReleaseLayout(delivered);
  expect(await readlink(layout.currentLink)).toBe(`releases/${sha}`);
  const kept = (await readdir(layout.releaseRoot)).sort();
  expect(kept).not.toContain('AGENTS.md');
  expect(kept).not.toContain('docs');
  expect(kept).not.toContain('scripts');
  expect(kept).not.toContain('src-one.ts');
  /* What the node reads (the fixture's runtime reads no file; its identity is the lockfile) and what it serves. */
  for (const file of [...(sparseReleaseTree(delivered) ?? []), 'site'])
    expect(kept).toContain(file);
  expect(kept).toContain('bun.lock');
  expect(kept).not.toContain('package.json');
  expect(await readFile(path.join(layout.releaseRoot, 'site/index.html'), 'utf8')).toBe(
    '<h1>home</h1>',
  );
  /*
   * The worktree is the node's as before: registered, and no tracked file reads as changed or
   * deleted although the rest of the commit was never written — the check the engine makes.
   */
  expect(
    await git(layout.releaseRoot, 'status', '--porcelain', '--untracked-files=no'),
  ).toBe('');
  expect(await git(layout.repositoryRoot, 'worktree', 'list')).toContain(
    layout.releaseRoot,
  );
});

test('a site release keeps the picture its passport names as the face, and no other document', async () => {
  const site = await staticSiteFixture();
  const passportFile = path.join(site.fixture.publisherRoot, '.passport.json');
  await writeFile(
    passportFile,
    JSON.stringify({
      ...JSON.parse(await readFile(passportFile, 'utf8')),
      presentation: { version: 1, asset: 'docs/presentation/face.png' },
    }),
  );
  await mkdir(path.join(site.fixture.publisherRoot, 'docs/presentation'), {
    recursive: true,
  });
  await writeFile(
    path.join(site.fixture.publisherRoot, 'docs/presentation/face.png'),
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]),
  );
  const sha = await commitWithSources(site.fixture, 'face');
  const options = ReleaseOptionsSchema.parse({ ...site.options, sha });
  const delivered = ReleaseOptionsSchema.parse({
    ...options,
    releaseArtifact: await artifactFor(options),
  });
  await runRelease(delivered);
  const layout = createReleaseLayout(delivered);
  expect((await readdir(path.join(layout.releaseRoot, 'docs'))).sort()).toEqual([
    'presentation',
  ]);
  expect(await readdir(path.join(layout.releaseRoot, 'docs/presentation'))).toEqual([
    'face.png',
  ]);
  expect(
    await git(layout.releaseRoot, 'status', '--porcelain', '--untracked-files=no'),
  ).toBe('');
});

test('a release that runs a process, or builds on the node, keeps the whole tree', async () => {
  const site = await staticSiteFixture();
  expect(sparseReleaseTree(site.options)).toBeNull();
  const withProcess = await createReleaseFixture();
  expect(
    sparseReleaseTree({
      project: withProcess.options.project,
      releaseArtifact: '/artifact',
    }),
  ).toBeNull();
  expect(sparseReleaseTree({ ...site.options, releaseArtifact: '/artifact' })).toEqual(
    [
      '.gitignore',
      '.passport.json',
      ...releaseTreeRequirements(site.options.project),
    ].sort(),
  );
});

test('the tree a site needs on the node is its manifest and lockfile, and nothing under scripts/release', () => {
  const { project } = boundStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving: { root: 'dist' },
      verification: { domain: 'landing.example', pages: ['/'] },
    },
    project: {
      branch: 'main',
      sshHost: 'node',
      runtimeRoot: '/srv/landing',
    },
  });
  expect(project.candidate.identityFiles).toEqual(['bun.lock']);
  expect(releaseTreeRequirements(project)).toEqual(['bun.lock', 'package.json']);
});

test('a release that keeps only what the node reads is returned to by its SHA, and its status is judged as a whole checkout', async () => {
  /* One generation declared; the one before the current is kept beside it as the rollback target. */
  const site = await staticSiteFixture({ retainedReleases: 1 });
  const released: string[] = [];
  for (const name of ['one', 'two', 'three']) {
    const sha = await commitWithSources(site.fixture, name);
    const options = ReleaseOptionsSchema.parse({ ...site.options, sha });
    const releaseArtifact = await artifactFor(options);
    if (released.length === 0)
      await runRelease(ReleaseOptionsSchema.parse({ ...options, releaseArtifact }));
    else {
      /* After the first, a release is rehearsed into a candidate and deployed by its digest. */
      const rehearsal = ReleaseOptionsSchema.parse({
        ...options,
        command: 'rehearse',
        releaseArtifact,
      });
      await runRelease(rehearsal);
      const receipt = z
        .looseObject({ candidateDigest: z.string() })
        .parse(
          JSON.parse(
            await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
          ),
        );
      await runRelease(
        ReleaseOptionsSchema.parse({
          ...options,
          command: 'deploy',
          candidateDigest: receipt.candidateDigest,
        }),
      );
    }
    released.push(sha);
  }
  const [first, second, third] = released;
  if (!first || !second || !third) throw new Error('three releases');
  const layout = createReleaseLayout(site.options);
  expect(await readlink(layout.currentLink)).toBe(`releases/${third}`);
  /*
   * What the removal of a release judges is its `git status` with ignored files, and the files
   * the release never wrote are not in it at all — not one reads as deleted — so a release that
   * keeps only what the node reads is judged as a whole checkout is.
   */
  for (const sha of released) {
    const status = await git(
      path.join(layout.releasesRoot, sha),
      'status',
      '--porcelain',
      '--ignored',
    );
    expect(status.split('\n').filter((line) => /^( D|D |.D)/.test(line))).toEqual([]);
    expect(status).not.toContain('AGENTS.md');
  }

  await runRelease(
    ReleaseOptionsSchema.parse({
      ...site.options,
      command: 'rollback',
      sha: second,
      plan: undefined,
      expectedCurrent: third,
    }),
  );
  expect(await readlink(layout.currentLink)).toBe(`releases/${second}`);
  expect(await readFile(path.join(layout.currentLink, 'site/index.html'), 'utf8')).toBe(
    '<h1>home</h1>',
  );
  expect(await readdir(path.join(layout.releasesRoot, second))).not.toContain('docs');
}, 120_000);
