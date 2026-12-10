import { expect, test } from 'bun:test';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { preflightEngineProductRelease } from '../src/engine/product-release.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { assertProductReleaseTreeReady } from '../src/product/product-release-preflight.ts';
import { initializeProductReleaseRegistry } from '../src/product/product-release-registry.ts';
import {
  prepareProductReleaseVersion,
  publishedDeliveryCommit,
} from '../src/product/product-version-preparation.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { createExactSourceBundle } from '../src/transports/repository.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { fixtureReleasePlan } from './project-fixture.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

async function fixture(annotated = false, version = '1.0.0') {
  const base = await manifestReleaseFixture();
  const manifest: object = await Bun.file(
    path.join(base.publisherRoot, 'package.json'),
  ).json();
  await Bun.write(
    path.join(base.publisherRoot, 'package.json'),
    JSON.stringify({
      ...manifest,
      version,
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await Bun.write(
    path.join(base.publisherRoot, 'CHANGELOG.md'),
    `## ${version}\n\nDeliver exact committed product source.\n`,
  );
  await git(base.publisherRoot, 'add', 'package.json', 'CHANGELOG.md');
  await git(base.publisherRoot, 'commit', '-m', 'declare product');
  const sha = await git(base.publisherRoot, 'rev-parse', 'HEAD');
  await git(
    base.publisherRoot,
    'tag',
    ...(annotated ? ['-a', '-m', `fixture ${version}`] : []),
    `v${version}`,
  );
  const registryFile = path.join(base.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);
  const project = boundReleaseProject({
    ...base.project,
    productRelease: {
      unit: ReleaseUnitSchema.parse({
        id: 'fixture',
        kind: 'application',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['scripts', 'bun.lock'],
        targets: ['linux-x64'],
        members: [],
        zeroMajorBreaking: 'minor',
        ...(version !== '1.0.0'
          ? { versionStrategy: { kind: 'calendar', timeZone: 'UTC' } }
          : {}),
      }),
      registryFile,
      target: 'linux-x64',
    },
  });
  const config = defineReleaseDeployConfig({
    project,
    projectRoot: base.publisherRoot,
    artifactRoot: base.root,
    runnerEntrypoint: path.join(base.publisherRoot, 'runner.ts'),
  });
  const options = ReleaseOptionsSchema.parse({ ...base.options, project, sha });
  return { ...base, config, options, sha };
}

for (const annotated of [false, true]) {
  test(`bundle delivers ${annotated ? 'annotated' : 'lightweight'} product tag into a target without it`, async () => {
    const f = await fixture(annotated);
    expect(await git(f.repositoryRoot, 'tag', '--list')).toBe('');
    const sourceBundle = await createExactSourceBundle(f.config, f.sha, null);
    await syncSource({ ...f.options, sourceBundle });
    for (const activeSha of [
      await git(f.publisherRoot, 'rev-parse', `${f.sha}^`),
      f.sha,
    ]) {
      const incremental = await createExactSourceBundle(f.config, f.sha, activeSha);
      await syncSource({ ...f.options, sourceBundle: incremental });
      expect((await preflightEngineProductRelease(f.options, {}))?.identity.sha).toBe(
        f.sha,
      );
    }
    expect(await git(f.repositoryRoot, 'rev-parse', 'refs/tags/v1.0.0')).toBe(
      await git(f.publisherRoot, 'rev-parse', 'refs/tags/v1.0.0'),
    );
    expect((await preflightEngineProductRelease(f.options, {}))?.identity.sha).toBe(
      f.sha,
    );
    await syncSource({ ...f.options, sourceBundle });
  });
}

test('conflicting target tag refuses the atomic ref update', async () => {
  const f = await fixture();
  const before = await git(f.repositoryRoot, 'rev-parse', 'main');
  await git(f.repositoryRoot, 'tag', 'v1.0.0', before);
  const sourceBundle = await createExactSourceBundle(f.config, f.sha, null);
  await expect(syncSource({ ...f.options, sourceBundle })).rejects.toThrow(
    'product-tag-conflict',
  );
  expect(await git(f.repositoryRoot, 'rev-parse', 'refs/tags/v1.0.0')).toBe(before);
  expect(await git(f.repositoryRoot, 'rev-parse', 'main')).toBe(before);
});

test('missing bundled tag and wrong bundled source refuse before changing refs', async () => {
  const f = await fixture();
  const before = await git(f.repositoryRoot, 'rev-parse', 'main');
  const sourceBundle = path.join(f.root, 'invalid.bundle');
  await git(f.publisherRoot, 'bundle', 'create', sourceBundle, 'refs/heads/main');
  await expect(syncSource({ ...f.options, sourceBundle })).rejects.toThrow(
    'product-tag-missing-from-source-bundle',
  );
  await git(f.publisherRoot, 'tag', '-f', 'v1.0.0', before);
  await git(
    f.publisherRoot,
    'bundle',
    'create',
    sourceBundle,
    'refs/heads/main',
    'refs/tags/v1.0.0',
  );
  await expect(syncSource({ ...f.options, sourceBundle })).rejects.toThrow(
    'product-tag-source-mismatch',
  );
  expect(await git(f.repositoryRoot, 'rev-parse', 'main')).toBe(before);
  expect(await git(f.repositoryRoot, 'tag', '--list')).toBe('');
});

test('publisher refuses missing or mismatched product tags and product snapshots', async () => {
  const f = await fixture();
  await git(f.publisherRoot, 'tag', '-d', 'v1.0.0');
  await expect(createExactSourceBundle(f.config, f.sha, null)).rejects.toThrow(
    'product-tag-missing',
  );
  const before = await git(f.repositoryRoot, 'rev-parse', 'main');
  await git(f.publisherRoot, 'tag', 'v1.0.0', before);
  await expect(createExactSourceBundle(f.config, f.sha, null)).rejects.toThrow(
    'product-tag-source-mismatch',
  );
  await expect(
    createExactSourceBundle(f.config, f.sha, null, { baseSha: f.sha, parentSha: f.sha }),
  ).rejects.toThrow('product-release-requires-committed-source');
});

test('returning a calendar tag’s notes names the commit that the node actually receives', async () => {
  const version = '2026.09.24.1';
  const f = await fixture(true, version);
  const root = f.publisherRoot;
  const unit = f.config.project.productRelease?.unit;
  if (!unit) throw new Error('fixture is missing its product declaration');
  const notes = 'Deliver exact committed product source.';
  const oldTag = await git(root, 'rev-parse', `refs/tags/v${version}`);
  const proofs: (readonly string[])[] = [];
  const request = {
    repositoryRoot: root,
    branch: f.project.branch,
    unit,
    now: new Date('2026-09-24T12:00:00Z'),
    admitNaming: async (sources: readonly string[]) => {
      proofs.push(sources);
    },
  };
  const changelog = path.join(root, unit.changelog);
  // Pending notes for another component may already exist beside the tagged section.
  const pending = '### web\n\nA pending change for the web component.';
  await Bun.write(
    changelog,
    `## Unreleased\n\n${pending}\n\n## ${version}\n\n${notes}\n`,
  );
  await git(root, 'commit', '-am', 'record pending notes');
  expect(
    await prepareProductReleaseVersion({ ...request, requirePrepared: true }),
  ).toMatchObject({ status: 'unchanged', sha: f.sha });
  expect((await assertProductReleaseTreeReady({ root, unit })).notes).toBe('tagged');

  await Bun.write(
    changelog,
    `## Unreleased\n\n${notes}\n\n${pending}\n\n## ${version}\n\nThis attempt stopped before activation.\n`,
  );
  await git(root, 'commit', '-am', 'return the stopped release’s notes');
  const head = await git(root, 'rev-parse', 'HEAD');
  expect(await publishedDeliveryCommit({ repositoryRoot: root, unit, head })).toBe(head);
  expect((await assertProductReleaseTreeReady({ root, unit })).notes).toBe('unreleased');
  await expect(
    prepareProductReleaseVersion({ ...request, requirePrepared: true }),
  ).rejects.toThrow('product-candidate-not-prepared');
  await expect(createExactSourceBundle(f.config, f.sha, null)).rejects.toThrow(
    'product-bundle-delivery-mismatch',
  );
  const stale = path.join(f.root, 'stale.bundle');
  await git(root, 'bundle', 'create', stale, 'refs/heads/main', `refs/tags/v${version}`);
  const before = await git(f.repositoryRoot, 'rev-parse', 'main');
  await expect(syncSource({ ...f.options, sourceBundle: stale })).rejects.toThrow(
    'product-bundle-delivery-mismatch',
  );
  expect(await git(f.repositoryRoot, 'rev-parse', 'main')).toBe(before);
  expect(await git(f.repositoryRoot, 'tag', '--list')).toBe('');
  expect(proofs).toEqual([]);
  const selected = { ...request, invocationComponents: ['backend'] };
  const named = await prepareProductReleaseVersion(selected);
  expect(named).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });
  expect(proofs).toEqual([[head]]);
  expect(await git(root, 'rev-parse', `${named.sha}^1`)).toBe(head);
  expect(await git(root, 'rev-parse', `refs/tags/v${version}`)).toBe(oldTag);
  expect(await prepareProductReleaseVersion(selected)).toMatchObject({
    status: 'current',
    sha: named.sha,
  });
  expect(await Bun.file(changelog).text()).toContain(`## Unreleased\n\n${pending}`);
  const options = { ...f.options, sha: named.sha };
  const bundle = await createExactSourceBundle(f.config, named.sha, null);
  await syncSource({ ...options, sourceBundle: bundle });
  expect(await preflightEngineProductRelease(options, {})).toMatchObject({
    version: named.version,
    notes,
    identity: { sha: named.sha },
  });
});

test('a docs-only branch delivers its exact tag and a branch with new shipping files refuses atomically', async () => {
  const f = await fixture(true);
  const root = f.publisherRoot;
  await Bun.write(path.join(root, 'README.md'), 'A newer document.\n');
  await git(root, 'add', 'README.md');
  await git(root, 'commit', '-m', 'update documentation');
  const docs = await git(root, 'rev-parse', 'HEAD');
  // The node may already hold the branch at the newer documentation commit but lack its product tag.
  await git(
    f.repositoryRoot,
    'fetch',
    '--no-tags',
    root,
    'refs/heads/main:refs/heads/main',
  );
  const bundle = await createExactSourceBundle(f.config, f.sha, null);
  await syncSource({ ...f.options, sourceBundle: bundle });
  expect(await git(f.repositoryRoot, 'rev-parse', 'main')).toBe(docs);
  expect((await preflightEngineProductRelease(f.options, {}))?.identity.sha).toBe(f.sha);
  await git(root, 'push', 'origin', 'main');
  await expect(
    executeDeployTransport({
      config: f.config,
      sha: f.sha,
      activeSha: null,
      plan: fixtureReleasePlan,
      mode: 'actions',
      startedAt: new Date(),
      orchestration: [],
    }),
  ).rejects.toThrow('Run deploy --direct');
  await Bun.write(path.join(root, 'scripts/new.ts'), 'export const feature = true;\n');
  await git(root, 'add', 'scripts/new.ts');
  await git(root, 'commit', '-m', 'change shipping files');
  await expect(createExactSourceBundle(f.config, f.sha, null)).rejects.toThrow(
    'product-bundle-delivery-mismatch',
  );
  const changed = path.join(f.root, 'changed.bundle');
  await git(root, 'bundle', 'create', changed, 'refs/heads/main', 'refs/tags/v1.0.0');
  await expect(syncSource({ ...f.options, sourceBundle: changed })).rejects.toThrow(
    'product-bundle-delivery-mismatch',
  );
  expect(await git(f.repositoryRoot, 'rev-parse', 'main')).toBe(docs);
});
