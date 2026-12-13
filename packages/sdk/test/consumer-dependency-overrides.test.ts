import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  assertNoDependencyOverrides,
  sdkDependencyOverrides,
} from '../src/consumer-dependency-overrides.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { createConsumerUpdatePlan } from '../src/consumer-update/plan.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();
const PINS = {
  zod: '4.6.5',
  stitchkit: '0.109.1',
  '@modelcontextprotocol/sdk': '1.32.1',
};
const reach = (manifest: unknown) =>
  sdkDependencyOverrides(manifest, new Set(Object.keys(PINS))).map(
    ({ field, path: keys, name, spec }) =>
      `${field}${keys.map((key) => `[${key}]`).join('')}=${name}@${spec}`,
  );

test('an override or resolution of an SDK dependency is found in every spelling that reaches it', () => {
  expect(reach({ overrides: { zod: '4.5.4' } })).toEqual(['overrides[zod]=zod@4.5.4']);
  expect(reach({ overrides: { 'zod@^4': '4.5.4' } })).toEqual([
    'overrides[zod@^4]=zod@4.5.4',
  ]);
  expect(reach({ overrides: { zod: { '.': '4.5.4' } } })).toEqual([
    'overrides[zod][.]=zod@4.5.4',
  ]);
  expect(reach({ overrides: { stitchdevkit: { zod: '4.5.4' } } })).toEqual([
    'overrides[stitchdevkit][zod]=zod@4.5.4',
  ]);
  expect(reach({ overrides: { '@modelcontextprotocol/sdk': '1.0.0' } })).toEqual([
    'overrides[@modelcontextprotocol/sdk]=@modelcontextprotocol/sdk@1.0.0',
  ]);
  expect(
    reach({
      resolutions: {
        zod: '4.5.4',
        '**/stitchkit': '0.108.1',
        'stitchdevkit/zod': '3.0.0',
        '**/@modelcontextprotocol/sdk': '1.0.0',
      },
    }),
  ).toEqual([
    'resolutions[zod]=zod@4.5.4',
    'resolutions[**/stitchkit]=stitchkit@0.108.1',
    'resolutions[stitchdevkit/zod]=zod@3.0.0',
    'resolutions[**/@modelcontextprotocol/sdk]=@modelcontextprotocol/sdk@1.0.0',
  ]);
});

test('an override scoped to another package, or of another package, does not reach the SDK', () => {
  expect(
    reach({
      overrides: { 'left-pad': '1.0.0', other: { zod: '3.0.0' }, app: { '.': '2.0.0' } },
      resolutions: { 'other/zod': '3.0.0', '**/left-pad': '1.0.0' },
    }),
  ).toEqual([]);
  expect(reach({ name: 'app' })).toEqual([]);
});

test('the refusal names the manifest, the field and key, and what the SDK installs', () => {
  const refuse = (manifest: unknown) =>
    assertNoDependencyOverrides({
      manifestFile: '/app/package.json',
      manifest,
      pins: PINS,
      previews: new Map(),
    });
  expect(() => refuse({ overrides: { zod: '4.5.4' } })).toThrow(
    '/app/package.json overrides["zod"] forces zod to 4.5.4, the SDK installs 4.6.5',
  );
  expect(() => refuse({ resolutions: { '**/stitchkit': '0.108.1' } })).toThrow(
    'resolutions["**/stitchkit"] forces stitchkit to 0.108.1',
  );
  expect(() => refuse({ overrides: { zod: '4.5.4' } })).toThrow(
    'devkit-sdk-dependency-override',
  );
  // The same version is not a difference.
  expect(() =>
    refuse({ overrides: { zod: '4.6.5' }, resolutions: { zod: '4.6.5' } }),
  ).not.toThrow();
});

test('an install plan refuses an application that overrides an SDK dependency, before it writes anything', async () => {
  const fixture = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE, {
    zod: '4.6.5',
  });
  const manifest = path.join(fixture.consumerRoot, 'package.json');
  await writeFile(
    manifest,
    JSON.stringify({ name: 'fixture', private: true, overrides: { zod: '4.5.4' } }),
  );
  await expect(createConsumerInstallPlan(fixture)).rejects.toThrow(
    'devkit-sdk-dependency-override',
  );
  await writeFile(
    manifest,
    JSON.stringify({ name: 'fixture', private: true, overrides: { zod: '4.6.5' } }),
  );
  await expect(createConsumerInstallPlan(fixture)).resolves.toMatchObject({
    version: MINIMUM_CONSUMER_RELEASE,
  });
});

test('an update plan and the doctor refuse an override added after the install, naming the manifest and key', async () => {
  const fixture = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE, {
    zod: '4.6.5',
  });
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(fixture))).mode).toBe(
    'applied',
  );
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {
      zod: '4.6.5',
    },
    fixture.origin,
  );
  const manifest = path.join(fixture.consumerRoot, 'package.json');
  const installed = JSON.parse(await readFile(manifest, 'utf8'));
  await writeFile(
    manifest,
    JSON.stringify({ ...installed, resolutions: { '**/zod': '4.5.4' } }),
  );
  const input = {
    consumerRoot: fixture.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  };
  await expect(createConsumerUpdatePlan(input)).rejects.toThrow(
    `devkit-sdk-dependency-override: ${manifest} resolutions["**/zod"] forces zod to 4.5.4`,
  );
  const sdk = (
    await doctorConsumer({
      root: fixture.consumerRoot,
      publicKeyPem: fixture.binding.publicKeyPem,
    })
  ).checks.find((check) => check.id === 'sdk-dependencies');
  expect(sdk).toMatchObject({ status: 'failed', blocking: true });
  expect(sdk?.detail).toContain('resolutions["**/zod"] forces zod to 4.5.4');
  await writeFile(manifest, JSON.stringify(installed));
  await expect(createConsumerUpdatePlan(input)).resolves.toMatchObject({
    version: releaseAfterMinimum(1),
  });
});
