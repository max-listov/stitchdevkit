import { expect, test } from 'bun:test';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  preflightEngineProductRelease,
  productBuildInputIds,
} from '../src/engine/product-release.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { initializeProductReleaseRegistry } from '../src/product/product-release-registry.ts';
import { buildInputDigest } from '../src/release/identity.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

async function inputFixture() {
  const f = await manifestReleaseFixture();
  const manifest = await Bun.file(path.join(f.publisherRoot, 'package.json')).json();
  await Bun.write(
    path.join(f.publisherRoot, 'package.json'),
    JSON.stringify({
      ...manifest,
      version: '1.0.0',
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await Bun.write(
    path.join(f.publisherRoot, 'CHANGELOG.md'),
    '## 1.0.0\n\nPublish the application contract.\n',
  );
  await git(f.publisherRoot, 'add', 'package.json', 'CHANGELOG.md');
  await git(f.publisherRoot, 'commit', '-m', 'product inputs');
  await git(f.publisherRoot, 'tag', 'v1.0.0');
  await git(f.publisherRoot, 'push', 'origin', 'main', 'v1.0.0');
  const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
  const registryFile = path.join(f.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);
  const project = boundReleaseProject({
    ...f.project,
    buildInputs: [
      { id: 'catalog', components: ['fixture'], fingerprint: async () => 'a'.repeat(64) },
      { id: 'assets', components: ['other'], fingerprint: async () => 'b'.repeat(64) },
    ],
    productRelease: {
      unit: {
        id: 'fixture',
        kind: 'application',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['scripts', 'bun.lock'],
        targets: ['linux-x64'],
        members: [],
        zeroMajorBreaking: 'minor',
      },
      registryFile,
      target: 'linux-x64',
    },
  });
  const options = ReleaseOptionsSchema.parse({ ...f.options, sha, project });
  await syncSource(options);
  return { f, options };
}

test('product inputs derive selected declarations and reject missing or unknown measurements', async () => {
  const { options } = await inputFixture();
  if (!options.plan) throw new Error('fixture requires plan');
  const selected = {
    ...options,
    plan: {
      ...options.plan,
      buildInputProviderIds: ['catalog'],
      buildInputFingerprints: { catalog: 'a'.repeat(64) },
    },
  };
  expect(productBuildInputIds(selected)).toEqual(['catalog']);
  expect(
    (await preflightEngineProductRelease(selected, { catalog: 'a'.repeat(64) }))?.version,
  ).toBe('1.0.0');
  await expect(preflightEngineProductRelease(selected, {})).rejects.toThrow(
    'product-build-inputs-must-match-declaration',
  );
  await expect(
    preflightEngineProductRelease(selected, {
      catalog: 'a'.repeat(64),
      surprise: 'b'.repeat(64),
    }),
  ).rejects.toThrow('product-build-inputs-must-match-declaration');
  expect(() =>
    productBuildInputIds({
      ...selected,
      plan: { ...selected.plan, buildInputProviderIds: ['surprise'] },
    }),
  ).toThrow('not-declared');
  const planless = { ...options, plan: undefined };
  expect(productBuildInputIds(planless)).toEqual(['assets', 'catalog']);
  expect((await preflightEngineProductRelease(planless))?.version).toBe('1.0.0');
  expect(
    await preflightEngineProductRelease(
      { ...planless, project: { ...options.project, productRelease: undefined } },
      {},
    ),
  ).toBeUndefined();
});

test('portable product data expectations come from declaration, not measured keys', async () => {
  const { options } = await inputFixture();
  if (!options.plan) throw new Error('fixture requires plan');
  const portable = {
    ...options,
    project: boundReleaseProject({
      ...options.project,
      buildMode: 'portable-artifact',
      buildBounds: ['environment', 'network'],
      buildData: [
        { id: 'catalog', describes: 'catalog data', environmentName: 'CATALOG_FILE' },
      ],
    }),
    plan: { ...options.plan, buildInputProviderIds: [] },
  };
  expect(productBuildInputIds(portable)).toEqual(['build-data:catalog']);
  await expect(preflightEngineProductRelease(portable, {})).rejects.toThrow(
    'product-build-inputs-must-match-declaration',
  );
  await expect(
    preflightEngineProductRelease(portable, { 'build-data:unknown': 'b'.repeat(64) }),
  ).rejects.toThrow('product-build-inputs-must-match-declaration');
  expect(
    (
      await preflightEngineProductRelease(portable, {
        'build-data:catalog': 'a'.repeat(64),
      })
    )?.version,
  ).toBe('1.0.0');
  const changed = await preflightEngineProductRelease(portable, {
    'build-data:catalog': 'b'.repeat(64),
  });
  expect(changed?.identity.inputDigest).not.toBe(
    (
      await preflightEngineProductRelease(portable, {
        'build-data:catalog': 'a'.repeat(64),
      })
    )?.identity.inputDigest,
  );
});

test('publication preflight preserves sealed fingerprints instead of measuring a later input', async () => {
  const { options } = await inputFixture();
  let calls = 0;
  const planless = {
    ...options,
    plan: undefined,
    project: boundReleaseProject({
      ...options.project,
      buildInputs: [
        {
          id: 'catalog',
          components: ['fixture'],
          fingerprint: async () => {
            calls++;
            return calls === 1 ? 'a'.repeat(64) : 'b'.repeat(64);
          },
        },
      ],
    }),
  };
  const initial = await preflightEngineProductRelease(planless);
  expect(calls).toBe(1);
  const sealed = await preflightEngineProductRelease(planless, {
    catalog: 'a'.repeat(64),
  });
  expect(calls).toBe(1);
  expect(sealed?.identity).toEqual(initial?.identity);
  expect(sealed?.identity.inputDigest).toBe(
    buildInputDigest({ catalog: 'a'.repeat(64) }),
  );
  await expect(preflightEngineProductRelease(planless, {})).rejects.toThrow(
    'product-build-inputs-must-match-declaration',
  );
});
