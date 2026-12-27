import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { previousBuildAssetsManifestPath } from '../src/contract/previous-build-assets-contract.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { DeploymentInstallApprovalSchema } from '../src/deployment/install-contract.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { keepPreviousBuildAssetsOfRelease } from '../src/engine/previous-build-assets.ts';
import {
  assertPreparedInstallation,
  assertPublishedOutputTrees,
  publishEngineProductRelease,
} from '../src/engine/product-release.ts';
import { runRelease } from '../src/engine/release.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { outputsWrittenAfterActivation } from '../src/host-apps/output-writes.ts';
import { withHostAppProductRelease } from '../src/host-apps/product-release.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { readProductionRuntimeManifest } from '../src/runtime/manifest.ts';
import { createPresentationNodeFixture } from './fixtures/host-apps-presentation.ts';
import {
  commitVersion,
  createProductFixture,
  FIXTURE_ASSETS,
  makeSnapshotReader,
  RawJsonRecordSchema,
} from './fixtures/product-release-reconcile-fixture.ts';

type ProductEnv = Awaited<ReturnType<typeof createProductFixture>>;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const DUMMY_BOOT = {
  unitFragmentSha256: 'a'.repeat(64),
  executable: 'build-output',
  cwd: '.',
  environmentFile: '.env',
  probe: { kind: 'http', url: 'http://127.0.0.1:4000/health', timeoutMs: 5_000 },
};

function registerDeployment(env: ProductEnv, manifest: ProductionRuntimeManifest) {
  return registerHostAppsDeployment({
    catalogFile: env.catalogFile,
    runtimeRoot: env.fixture.runtimeRoot,
    manifest: ProductionRuntimeManifestSchema.parse({
      ...manifest,
      targets: manifest.targets.map((target) =>
        target.kind === 'systemd' && target.operator
          ? { ...target, operator: { ...target.operator, boot: DUMMY_BOOT } }
          : target,
      ),
    }),
  });
}

async function assertDeploymentInstallGuards(
  env: ProductEnv,
  first: ReleaseOptions,
  second: ReleaseOptions,
  secondManifest: ProductionRuntimeManifest,
) {
  const secondLayout = env.layoutOf(second);
  const secondPublication = secondManifest.productRelease;
  const artifact = secondPublication?.artifacts[0];
  if (!secondPublication || !artifact) throw new Error('artifact missing');
  await expect(
    assertPublishedOutputTrees({
      root: secondLayout.releaseRoot,
      project: env.project,
      sha: second.sha,
      artifact,
    }),
  ).rejects.toThrow('deployment-install-artifact-does-not-match-published-outputs');
  const zero = '0'.repeat(64);
  const rel = secondPublication.release;
  const planBody = {
    schema: 'deployment-install-plan/v1',
    deployment: secondManifest.identity,
    target: {
      nodeId: 'fixture-node',
      runtimeRoot: env.fixture.runtimeRoot,
      bindingDigest: zero,
    },
    release: {
      requestedVersion: rel.version,
      version: rel.version,
      tag: rel.tag,
      sha: second.sha,
      publicationDigest: zero,
    },
    artifact: {
      target: artifact.target,
      identity: {
        schema: 'artifact-identity/v1',
        release: rel.identity,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        digest: zero,
      },
      contentDigest: zero,
      gateReceiptDigest: zero,
    },
    actions: { kind: 'adopt-and-activate', ports: {}, releasePlan: env.plan },
  };
  const deploymentInstall = DeploymentInstallApprovalSchema.parse({
    plan: { ...planBody, digest: canonicalDigest(planBody) },
    publication: secondPublication,
    projectDigest: zero,
    nodeDigest: zero,
  });
  const secondMeta = await readReleaseMetadata(secondLayout);
  await expect(
    assertPreparedInstallation({ ...second, deploymentInstall }, secondMeta),
  ).rejects.toThrow('deployment-install-prepared-candidate-conflict');
  expect(
    await keepPreviousBuildAssetsOfRelease({
      options: { ...second, deploymentInstall },
      releaseRoot: secondLayout.releaseRoot,
      releasesRoot: secondLayout.releasesRoot,
      previousSha: first.sha,
      builtOutputs: ['site'],
    }),
  ).toEqual([]);
}

async function assertCopiedReusedOutputs(
  env: ProductEnv,
  second: ReleaseOptions,
  originalMetaText: string,
  builtDigest: string,
  servedDigest: string,
) {
  const secondLayout = env.layoutOf(second);
  const copiedSha = await commitVersion(env.fixture.publisherRoot, '1.0.5', 'five');
  await git(
    env.project.repositoryRoot,
    'fetch',
    'origin',
    'refs/heads/main:refs/heads/main',
    '--tags',
  );
  const copiedOptions = ReleaseOptionsSchema.parse({
    ...second,
    command: 'auto',
    sha: copiedSha,
    invocationId: crypto.randomUUID(),
  });
  const copiedLayout = env.layoutOf(copiedOptions);
  await cp(
    path.join(secondLayout.releaseRoot, 'site'),
    path.join(copiedLayout.releaseRoot, 'site'),
    { recursive: true },
  );
  await cp(
    path.join(secondLayout.releaseRoot, 'build-output'),
    path.join(copiedLayout.releaseRoot, 'build-output'),
    { recursive: true },
  );
  const copiedPublish = () =>
    publishEngineProductRelease({
      options: copiedOptions,
      fingerprints: {},
      outputs: ['build-output', 'site'],
      reused: {},
      copiedReusedOutputs: ['site'],
      previousSha: second.sha,
    });
  expect((await copiedPublish())?.copiedPreviousBuildAssetDigests).toEqual({
    site: { builtDigest, servedDigest },
  });
  const parsedOriginal = RawJsonRecordSchema.parse(JSON.parse(originalMetaText));
  const { previousBuildAssetDigests: _omitted, ...legacyPrevMeta } = parsedOriginal;
  await writeFile(
    secondLayout.metadataPath,
    `${JSON.stringify(legacyPrevMeta, null, 2)}\n`,
  );
  expect((await copiedPublish())?.copiedPreviousBuildAssetDigests).toEqual({
    site: { builtDigest, servedDigest },
  });
  // Empty {} previousBuildAssetDigests disables the legacy anchor for copiedReusedOutputs.
  await writeFile(
    secondLayout.metadataPath,
    `${JSON.stringify({ ...legacyPrevMeta, previousBuildAssetDigests: {} }, null, 2)}\n`,
  );
  await expect(copiedPublish()).rejects.toThrow(
    'product-reused-output-evidence-mismatch',
  );
  await writeFile(secondLayout.metadataPath, originalMetaText);

  await writeFile(path.join(copiedLayout.releaseRoot, FIXTURE_ASSETS, 'evil.js'), 'evil');
  const manifestFile = previousBuildAssetsManifestPath(
    path.join(copiedLayout.releaseRoot, FIXTURE_ASSETS),
  );
  const forged = RawJsonRecordSchema.parse(await Bun.file(manifestFile).json());
  const forgedFiles = z
    .array(z.strictObject({ path: z.string(), sha256: z.string(), bytes: z.number() }))
    .parse(forged.files);
  const nextFiles = [
    ...forgedFiles,
    { path: 'evil.js', sha256: sha256('evil'), bytes: 4 },
  ];
  await writeFile(manifestFile, JSON.stringify({ ...forged, files: nextFiles }));
  await expect(copiedPublish()).rejects.toThrow(
    'product-reused-output-evidence-mismatch',
  );
  await rm(copiedLayout.releaseRoot, { recursive: true, force: true });
}

async function assertLegacyFallbackAndTamper(
  env: ProductEnv,
  second: ReleaseOptions,
  originalMetaText: string,
  units: Record<string, string | null>,
) {
  const secondLayout = env.layoutOf(second);
  const { previousBuildAssetDigests: _omitted, ...legacyMeta } =
    RawJsonRecordSchema.parse(JSON.parse(originalMetaText));
  await writeFile(secondLayout.metadataPath, `${JSON.stringify(legacyMeta, null, 2)}\n`);
  const fixtureRow = async (read = makeSnapshotReader(env.catalogFile, units)) =>
    (await read()).rows.find((row) => row.identity.projectId === 'fixture');
  const warmLegacyReader = makeSnapshotReader(env.catalogFile, units);
  const rowLegacy = await fixtureRow(warmLegacyReader);
  expect(rowLegacy?.state).toBe('running');
  expect(rowLegacy?.productRelease?.version).toBe('1.0.1');

  const undeclared = path.join(secondLayout.releaseRoot, FIXTURE_ASSETS, 'undeclared.js');
  await writeFile(undeclared, 'bad');
  expect((await fixtureRow())?.state).toBe('degraded');
  await rm(undeclared);

  const v2ManifestPath = previousBuildAssetsManifestPath(
    path.join(secondLayout.releaseRoot, FIXTURE_ASSETS),
  );
  const v2ManifestBackup = await readFile(v2ManifestPath, 'utf8');
  await writeFile(v2ManifestPath, '{not-json');
  const snapCorrupt = await warmLegacyReader();
  expect(
    snapCorrupt.rows.find((row) => row.identity.projectId === 'fixture')?.state,
  ).toBe('degraded');
  expect(
    snapCorrupt.rows.find((row) => row.identity.projectId === 'face-fixture')?.state,
  ).toBe('running');
  const symTarget = path.join(env.fixture.root, 'sym-manifest.json');
  await writeFile(symTarget, v2ManifestBackup);
  await rm(v2ManifestPath);
  await symlink(symTarget, v2ManifestPath);
  expect((await fixtureRow(warmLegacyReader))?.state).toBe('degraded');
  await rm(v2ManifestPath);
  await writeFile(v2ManifestPath, v2ManifestBackup);
}

async function assertRecordedTrustBoundary(
  env: ProductEnv,
  second: ReleaseOptions,
  originalMetaText: string,
  bindingSite: string,
  units: Record<string, string | null>,
) {
  const secondLayout = env.layoutOf(second);
  const tamperedMeta = RawJsonRecordSchema.parse(JSON.parse(originalMetaText));
  const activation = RawJsonRecordSchema.parse(tamperedMeta.processActivation);
  const bindings = RawJsonRecordSchema.parse(activation.bindings);
  const apiBinding = RawJsonRecordSchema.parse(bindings['fixture-api']);
  const apiOutputs = RawJsonRecordSchema.parse(apiBinding.outputs);
  await writeFile(
    secondLayout.metadataPath,
    `${JSON.stringify(
      {
        ...tamperedMeta,
        processActivation: {
          ...activation,
          bindings: {
            ...bindings,
            'fixture-api': {
              ...apiBinding,
              outputs: { ...apiOutputs, site: 'f'.repeat(64) },
            },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  const tamperedRow = (await makeSnapshotReader(env.catalogFile, units)()).rows.find(
    (row) => row.identity.projectId === 'fixture',
  );
  expect(tamperedRow?.state).toBe('degraded');
  expect(tamperedRow?.incident).toBe(
    'product-release-binding-mismatch:output-digest-mismatch:fixture-api:site',
  );

  await writeFile(secondLayout.metadataPath, originalMetaText);
  const past = new Date(Date.now() - 10_000);
  await utimes(secondLayout.metadataPath, past, past);
  await writeFile(
    path.join(secondLayout.releaseRoot, 'site/post.js'),
    'mutated after activation',
  );
  const written = await outputsWrittenAfterActivation(
    await makeSnapshotReader(env.catalogFile, units)(),
  );
  expect(written.some((item) => item.output === 'site')).toBe(true);
  await expect(
    runRelease(
      ReleaseOptionsSchema.parse({
        ...second,
        command: 'verify',
        plan: undefined,
        invocationId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toThrow('Process runtime output digest changed');
  const liveDigest = (
    await hashOutputTrees(secondLayout.releaseRoot, ['site'], { project: env.project })
  ).site;
  expect(liveDigest).not.toBe(bindingSite);
}

describe('productRelease reconciliation across previousBuildAssets releases', () => {
  test('reconciles v1 -> v2, selective v3, full v4, rollback v2, and legacy 0.318.1 fallback while failing closed on tamper', async () => {
    const env = await createProductFixture();
    const first = await env.release('1.0.0', 'one', 'bootstrap');
    expect(
      (await readReleaseMetadata(env.layoutOf(first))).previousBuildAssetDigests,
    ).toEqual({});

    const second = await env.release('1.0.1', 'two', 'auto');
    const secondLayout = env.layoutOf(second);
    const secondMeta = await readReleaseMetadata(secondLayout);
    const secondManifest = await readProductionRuntimeManifest(secondLayout);
    if (!secondManifest) throw new Error('second manifest missing');
    const publishedSite = secondManifest.productRelease?.artifacts[0]?.outputs.site;
    const bindingSite =
      secondMeta.processActivation?.bindings['fixture-api']?.outputs.site;
    if (!publishedSite || 'processes' in publishedSite || !bindingSite) {
      throw new Error('expected published and bound site digests');
    }
    expect(publishedSite.digest).not.toBe(bindingSite);
    expect(secondMeta.previousBuildAssetDigests).toEqual({
      site: { builtDigest: publishedSite.digest, servedDigest: bindingSite },
    });

    await registerDeployment(env, secondManifest);
    const workingDirs: Record<string, string | null> = {
      'fixture-api.service': secondLayout.releaseRoot,
    };
    const reader = makeSnapshotReader(env.catalogFile, workingDirs);
    const rowV2 = (await reader()).rows.find((row) => row.identity.targetId === 'api');
    expect({
      state: rowV2?.state,
      incident: rowV2?.incident,
      version: rowV2?.productRelease?.version,
    }).toEqual({ state: 'running', incident: null, version: '1.0.1' });
    if (!rowV2) throw new Error('rowV2 missing');
    const withoutReconcile = withHostAppProductRelease(
      { ...rowV2, productRelease: undefined },
      [secondManifest],
    );
    expect(withoutReconcile.state).toBe('degraded');
    expect(withoutReconcile.incident).toBe(
      'product-release-binding-mismatch:output-digest-mismatch:fixture-api:site',
    );

    // Selective v3 reusing v2's bindings stays running on the fast path.
    const thirdSha = await commitVersion(env.fixture.publisherRoot, '1.0.2', 'three-src');
    const selectivePlan = ComponentReleasePlanSchema.parse({
      ...env.plan,
      kind: 'selective',
      builds: [],
      outputs: [],
      reusedOutputs: ['build-output', 'site'],
      processes: [],
    });
    const third = ReleaseOptionsSchema.parse({
      ...second,
      command: 'auto',
      sha: thirdSha,
      plan: selectivePlan,
      invocationId: crypto.randomUUID(),
    });
    await runRelease(third);
    const thirdManifest = await readProductionRuntimeManifest(env.layoutOf(third));
    if (!thirdManifest) throw new Error('third manifest missing');
    await registerDeployment(env, thirdManifest);
    const rowV3 = (await reader()).rows.find((row) => row.identity.targetId === 'api');
    expect(rowV3?.state).toBe('running');
    expect(rowV3?.productRelease?.version).toBe('1.0.2');

    // Full v4 after selective v3 inherits from v2 (manifest.from === v2 !== previousSha v3) and stays running.
    const fourth = await env.release('1.0.4', 'four', 'auto');
    const fourthLayout = env.layoutOf(fourth);
    const fourthManifest = await readProductionRuntimeManifest(fourthLayout);
    if (!fourthManifest) throw new Error('fourth manifest missing');
    await registerDeployment(env, fourthManifest);
    workingDirs['fixture-api.service'] = fourthLayout.releaseRoot;
    const rowV4 = (await reader()).rows.find((row) => row.identity.targetId === 'api');
    expect(rowV4?.state).toBe('running');
    expect(rowV4?.productRelease?.version).toBe('1.0.4');
    const fourthManifestFile = previousBuildAssetsManifestPath(
      path.join(fourthLayout.releaseRoot, FIXTURE_ASSETS),
    );
    expect(
      RawJsonRecordSchema.parse(await Bun.file(fourthManifestFile).json()).from,
    ).toBe(second.sha);

    // Rollback from v4 back to v2 stays running with v2's productRelease.
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...second,
        command: 'rollback',
        expectedCurrent: fourth.sha,
        plan: undefined,
        invocationId: crypto.randomUUID(),
      }),
    );
    await registerDeployment(env, secondManifest);
    workingDirs['fixture-api.service'] = secondLayout.releaseRoot;
    const rowRollback = (await reader()).rows.find(
      (row) => row.identity.targetId === 'api',
    );
    expect(rowRollback?.state).toBe('running');
    expect(rowRollback?.productRelease?.version).toBe('1.0.1');

    const originalMetaText = await readFile(secondLayout.metadataPath, 'utf8');
    await assertDeploymentInstallGuards(env, first, second, secondManifest);
    await assertCopiedReusedOutputs(
      env,
      second,
      originalMetaText,
      publishedSite.digest,
      bindingSite,
    );

    const sibling = await createPresentationNodeFixture();
    const siblingRuntimeRoot = path.dirname(path.dirname(sibling.releaseRoot));
    const siblingManifest = ProductionRuntimeManifestSchema.parse(
      await Bun.file(
        path.join(sibling.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
      ).json(),
    );
    await symlink(sibling.releaseRoot, path.join(siblingRuntimeRoot, 'current'));
    await registerHostAppsDeployment({
      catalogFile: env.catalogFile,
      runtimeRoot: siblingRuntimeRoot,
      manifest: siblingManifest,
    });
    const units: Record<string, string | null> = {
      'fixture-api.service': secondLayout.releaseRoot,
      'face-api.service': null,
    };
    await assertLegacyFallbackAndTamper(env, second, originalMetaText, units);
    await assertRecordedTrustBoundary(env, second, originalMetaText, bindingSite, units);
  }, 180_000);
});
