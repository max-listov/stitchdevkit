import { describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { discardReleaseCandidate } from '../src/artifact/candidate-discard.ts';
import { selectInstallPublication } from '../src/deployment/install-publication.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { readReleasePrivateEnvironment } from '../src/engine/release-binding.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import {
  initializeProductReleaseRegistry,
  publishProductRelease,
  readProductReleaseRegistry,
  readProductReleaseRegistryState,
} from '../src/product/product-release-registry.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

async function commitVersion(root: string, version: string): Promise<string> {
  const manifest: object = await Bun.file(path.join(root, 'package.json')).json();
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({
      ...manifest,
      version,
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await Bun.write(
    path.join(root, 'CHANGELOG.md'),
    `## ${version}\n\nDeliver verified release ${version} for the fixture application.\n`,
  );
  await git(root, 'add', 'package.json', 'CHANGELOG.md');
  await git(root, 'commit', '-m', `release ${version}`);
  await git(root, 'tag', `v${version}`);
  await git(root, 'push', 'origin', 'main', `v${version}`);
  return git(root, 'rev-parse', 'HEAD');
}

async function createProvisionalReleaseHarness(input?: {
  nonDeterministicBuild?: boolean;
  verifyFailureRecovery?: 'rollback' | 'manual';
}) {
  const fixture = await manifestReleaseFixture();
  const registryFile = path.join(fixture.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);

  if (input?.nonDeterministicBuild) {
    await Bun.write(
      path.join(fixture.publisherRoot, 'scripts/build.ts'),
      [
        "await Bun.write('build-output', 'build-' + crypto.randomUUID() + '\\n');",
        "await Bun.write('.build-cache/entry', 'cache\\n');",
        '',
      ].join('\n'),
    );
    await git(fixture.publisherRoot, 'add', 'scripts/build.ts');
  }

  let failActivationForSha: string | null = null;
  let failVerifyForSha: string | null = null;
  const supervisor = fixture.project.processSupervisor;

  const productRelease = {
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
    }),
    registryFile,
    target: 'linux-x64',
  };

  const project = boundReleaseProject({
    ...fixture.project,
    retainedReleases: 3,
    ...(input?.verifyFailureRecovery
      ? {
          recovery: {
            verificationFailure: {
              withoutDatabaseChanges: input.verifyFailureRecovery,
              withDatabaseChanges: input.verifyFailureRecovery,
            },
          },
        }
      : {}),
    probes: fixture.project.probes.map((probe) =>
      probe.id === 'health'
        ? {
            ...probe,
            async verify(context) {
              if (context.sha === failVerifyForSha) {
                throw new Error('simulated verification probe failure');
              }
              await probe.verify(context);
            },
          }
        : probe,
    ),
    productRelease,
    processSupervisor: {
      ...supervisor,
      async activate(context, activationInput) {
        if (activationInput.bindings['fixture-api']?.sha === failActivationForSha) {
          failActivationForSha = null;
          throw new ProcessActivationFailure('simulated pre-start activation failure', {
            actions: {},
            after: {},
            observation: 'complete',
            servingGeneration: 'previous',
            progress: {
              candidateStart: 'not-attempted',
              currentSwitch: 'not-attempted',
              activationCompleted: false,
            },
          });
        }
        return supervisor.activate(context, activationInput);
      },
    },
  });

  const plan = ComponentReleasePlanSchema.parse({
    ...fixture.options.plan,
    gates: ['fixture-gate'],
    probes: ['health'],
  });

  const optionsFor = (sha: string, command: 'bootstrap' | 'auto' | 'verify' = 'auto') =>
    ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      plan,
      command,
      sha,
      invocationId: crypto.randomUUID(),
    });

  return {
    fixture,
    registryFile,
    productRelease,
    optionsFor,
    failNextActivation(sha: string) {
      failActivationForSha = sha;
    },
    setVerifyFailureSha(sha: string | null) {
      failVerifyForSha = sha;
    },
  };
}

describe('provisional product release publication and sealing', () => {
  test('non-deterministic rebuild after failed activate succeeds via discardReleaseCandidate and via manual rm + prune', async () => {
    const harness = await createProvisionalReleaseHarness({
      nonDeterministicBuild: true,
    });
    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    /* Path A: discardReleaseCandidate removes worktree + receipt and retracts unverified target. */
    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2Options = harness.optionsFor(v2Sha, 'auto');
    harness.failNextActivation(v2Sha);
    await expect(runRelease(v2Options)).rejects.toThrow(
      'simulated pre-start activation failure',
    );
    const v2Layout = createReleaseLayout(v2Options);
    expect(await pathExists(v2Layout.rehearsalReceiptPath)).toBeTrue();

    const discardResult = await discardReleaseCandidate(v2Options);
    expect(discardResult).toEqual({
      status: 'discarded',
      sha: v2Sha,
      releaseRoot: v2Layout.releaseRoot,
    });
    expect(await pathExists(v2Layout.rehearsalReceiptPath)).toBeFalse();
    const afterDiscard = await readProductReleaseRegistryState(harness.registryFile);
    if (afterDiscard.status !== 'ok') throw new Error(afterDiscard.reason);
    expect(afterDiscard.publications.map((entry) => entry.release.version)).toEqual([
      '1.0.0',
    ]);
    expect(afterDiscard.unverifiedTargets).toEqual([]);

    await runRelease(harness.optionsFor(v2Sha, 'auto'));
    expect(await getActiveReleaseSha(v2Layout)).toBe(v2Sha);
    const afterV2 = await readProductReleaseRegistryState(harness.registryFile);
    if (afterV2.status !== 'ok') throw new Error(afterV2.reason);
    expect(afterV2.publications.map((entry) => entry.release.version)).toEqual([
      '1.0.0',
      '1.0.1',
    ]);
    expect(afterV2.unverifiedTargets).toEqual([]);

    /* Path B: manual rm + git worktree prune leaves provisional registry entry; rebuild replaces it cleanly. */
    const v3Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.2');
    const v3Options = harness.optionsFor(v3Sha, 'auto');
    harness.failNextActivation(v3Sha);
    await expect(runRelease(v3Options)).rejects.toThrow(
      'simulated pre-start activation failure',
    );
    const v3Layout = createReleaseLayout(v3Options);
    const beforeRebuild = await readProductReleaseRegistryState(harness.registryFile);
    if (beforeRebuild.status !== 'ok') throw new Error(beforeRebuild.reason);
    const provisionalV3 = beforeRebuild.publications.find(
      (entry) => entry.release.version === '1.0.2',
    );
    expect(provisionalV3).toBeDefined();
    expect(beforeRebuild.unverifiedTargets).toEqual([
      { unitId: 'fixture', version: '1.0.2', target: 'linux-x64' },
    ]);

    await rm(v3Layout.releaseRoot, { recursive: true, force: true });
    await git(v3Layout.repositoryRoot, 'worktree', 'prune');

    await runRelease(harness.optionsFor(v3Sha, 'auto'));
    expect(await getActiveReleaseSha(v3Layout)).toBe(v3Sha);
    const afterV3 = await readProductReleaseRegistryState(harness.registryFile);
    if (afterV3.status !== 'ok') throw new Error(afterV3.reason);
    expect(afterV3.unverifiedTargets).toEqual([]);
    const sealedV3 = afterV3.publications.find(
      (entry) => entry.release.version === '1.0.2',
    );
    expect(sealedV3).toBeDefined();
    expect(sealedV3?.artifacts[0]?.outputs['build-output']).not.toEqual(
      provisionalV3?.artifacts[0]?.outputs['build-output'],
    );
  }, 180_000);

  test('verified version stays immutable after bootstrap, superseding release, and candidate removal', async () => {
    const harness = await createProvisionalReleaseHarness({
      nonDeterministicBuild: true,
    });
    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    const v1Options = harness.optionsFor(v1Sha, 'bootstrap');
    await runRelease(v1Options);

    const v1State = await readProductReleaseRegistryState(harness.registryFile);
    if (v1State.status !== 'ok') throw new Error(v1State.reason);
    expect(v1State.unverifiedTargets).toEqual([]);
    const v1Published = v1State.publications.find(
      (entry) => entry.release.version === '1.0.0',
    );
    expect(v1Published).toBeDefined();

    /* Supersede v1.0.0 with v1.0.1 so v1.0.0 is no longer serving. */
    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    await runRelease(harness.optionsFor(v2Sha, 'auto'));

    /* Discarding the old verified v1.0.0 candidate must never retract it from the registry. */
    const discardV1 = await discardReleaseCandidate(v1Options);
    expect(discardV1.status).toBe('discarded');
    const afterDiscard = await readProductReleaseRegistry(harness.registryFile);
    if (afterDiscard.status !== 'ok') throw new Error(afterDiscard.reason);
    expect(
      afterDiscard.publications.find((entry) => entry.release.version === '1.0.0'),
    ).toEqual(v1Published);

    /* Rebuilding verified v1.0.0 with different output bytes must fail with actionable conflict. */
    const refusal = await prepareRelease(harness.optionsFor(v1Sha, 'auto')).then(
      () => '',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(refusal).toContain('product-artifact-conflict: linux-x64');
    expect(refusal).toContain('fixture@1.0.0');
    expect(refusal).toContain('## Unreleased');

    const registryAfterConflict = await readProductReleaseRegistry(harness.registryFile);
    if (registryAfterConflict.status !== 'ok') {
      throw new Error(registryAfterConflict.reason);
    }
    expect(
      registryAfterConflict.publications.find(
        (entry) => entry.release.version === '1.0.0',
      ),
    ).toEqual(v1Published);
  }, 180_000);

  test('selectInstallPublication refuses unverified targets and direct verifyRelease seals only when persisting', async () => {
    const harness = await createProvisionalReleaseHarness();
    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2Options = harness.optionsFor(v2Sha, 'auto');
    harness.failNextActivation(v2Sha);
    await expect(runRelease(v2Options)).rejects.toThrow(
      'simulated pre-start activation failure',
    );

    await expect(
      selectInstallPublication({
        declaration: harness.productRelease,
        version: '1.0.1',
      }),
    ).rejects.toThrow('deployment-install-publication-unverified');

    const latestWhileUnverified = await selectInstallPublication({
      declaration: harness.productRelease,
    });
    expect(latestWhileUnverified.publication.release.version).toBe('1.0.0');

    /*
     * Mark v1.0.0 provisionally unverified in the registry and verify that direct
     * `verifyRelease` leaves it unverified when `persistVerification: false` and seals it
     * when `persistVerification` is enabled.
     */
    const stateBeforeDirectVerify = await readProductReleaseRegistryState(
      harness.registryFile,
    );
    if (stateBeforeDirectVerify.status !== 'ok') {
      throw new Error(stateBeforeDirectVerify.reason);
    }
    await Bun.write(
      harness.registryFile,
      `${JSON.stringify({
        schema: 'product-release-registry/v1',
        publications: stateBeforeDirectVerify.publications,
        unverifiedTargets: [
          ...stateBeforeDirectVerify.unverifiedTargets,
          { unitId: 'fixture', version: '1.0.0', target: 'linux-x64' },
        ],
      })}\n`,
    );
    const v1VerifyOptions = harness.optionsFor(v1Sha, 'verify');
    const privateEnvironment = await readReleasePrivateEnvironment(v1VerifyOptions);
    await verifyRelease(v1VerifyOptions, privateEnvironment, {
      logWindow: 'verification',
      persistVerification: false,
    });
    const afterReadOnlyVerify = await readProductReleaseRegistryState(
      harness.registryFile,
    );
    if (afterReadOnlyVerify.status !== 'ok') throw new Error(afterReadOnlyVerify.reason);
    expect(afterReadOnlyVerify.unverifiedTargets).toContainEqual({
      unitId: 'fixture',
      version: '1.0.0',
      target: 'linux-x64',
    });

    await verifyRelease(v1VerifyOptions, privateEnvironment, {
      logWindow: 'verification',
      persistVerification: true,
    });
    const afterPersistedVerify = await readProductReleaseRegistryState(
      harness.registryFile,
    );
    if (afterPersistedVerify.status !== 'ok') {
      throw new Error(afterPersistedVerify.reason);
    }
    expect(afterPersistedVerify.unverifiedTargets).toEqual([
      { unitId: 'fixture', version: '1.0.1', target: 'linux-x64' },
    ]);

    const v1Publication = afterPersistedVerify.publications.find(
      (entry) => entry.release.version === '1.0.0',
    );
    const v1Artifact = v1Publication?.artifacts[0];
    if (!v1Publication || !v1Artifact) throw new Error('missing v1.0.0 publication');
    await expect(
      publishProductRelease({
        registryFile: harness.registryFile,
        release: v1Publication.release,
        artifact: {
          ...v1Artifact,
          outputs: { 'build-output': { sha: v1Sha, digest: 'f'.repeat(64) } },
        },
        provisional: true,
      }),
    ).rejects.toThrow('product-artifact-conflict');
  }, 120_000);

  test('repeat prepare for an active but unverified SHA keeps target unverified and allows rebuild until verifyRelease seals it', async () => {
    const harness = await createProvisionalReleaseHarness({
      nonDeterministicBuild: true,
      verifyFailureRecovery: 'manual',
    });
    const v1Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.0');
    await runRelease(harness.optionsFor(v1Sha, 'bootstrap'));

    /* Activate v1.0.1 so `current` points to v1.0.1, but fail verification before sealing. */
    const v2Sha = await commitVersion(harness.fixture.publisherRoot, '1.0.1');
    const v2Options = harness.optionsFor(v2Sha, 'auto');
    harness.setVerifyFailureSha(v2Sha);
    await expect(runRelease(v2Options)).rejects.toThrow(
      'simulated verification probe failure',
    );
    const v2Layout = createReleaseLayout(v2Options);
    expect(await getActiveReleaseSha(v2Layout)).toBe(v2Sha);

    const stateAfterFailedVerify = await readProductReleaseRegistryState(
      harness.registryFile,
    );
    if (stateAfterFailedVerify.status !== 'ok') {
      throw new Error(stateAfterFailedVerify.reason);
    }
    expect(stateAfterFailedVerify.unverifiedTargets).toEqual([
      { unitId: 'fixture', version: '1.0.1', target: 'linux-x64' },
    ]);

    /*
     * First, repeat prepare while `v2Layout` still exists and `activeSha === v2Sha`:
     * identical outputs must NOT prematurely seal `unverifiedTargets`.
     */
    await prepareRelease(harness.optionsFor(v2Sha, 'auto'));
    const stateAfterIdempotentPrepare = await readProductReleaseRegistryState(
      harness.registryFile,
    );
    if (stateAfterIdempotentPrepare.status !== 'ok') {
      throw new Error(stateAfterIdempotentPrepare.reason);
    }
    expect(stateAfterIdempotentPrepare.unverifiedTargets).toEqual([
      { unitId: 'fixture', version: '1.0.1', target: 'linux-x64' },
    ]);

    /*
     * Second, repeat prepare with a fresh non-deterministic rebuild while `activeSha === v2Sha`:
     * must NOT prematurely seal `unverifiedTargets` and must NOT fail with `product-artifact-conflict`.
     */
    await rm(v2Layout.releaseRoot, { recursive: true, force: true });
    await git(v2Layout.repositoryRoot, 'worktree', 'prune');
    await prepareRelease(harness.optionsFor(v2Sha, 'auto'));

    const stateAfterRepeatPrepare = await readProductReleaseRegistryState(
      harness.registryFile,
    );
    if (stateAfterRepeatPrepare.status !== 'ok') {
      throw new Error(stateAfterRepeatPrepare.reason);
    }
    expect(stateAfterRepeatPrepare.unverifiedTargets).toEqual([
      { unitId: 'fixture', version: '1.0.1', target: 'linux-x64' },
    ]);

    /* Only verified persistence seals the target and makes it immutable. */
    harness.setVerifyFailureSha(null);
    const v2VerifyOptions = harness.optionsFor(v2Sha, 'verify');
    const privateEnvironment = await readReleasePrivateEnvironment(v2VerifyOptions);
    await activateRelease(harness.optionsFor(v2Sha, 'auto'), privateEnvironment);
    await verifyRelease(v2VerifyOptions, privateEnvironment, {
      logWindow: 'verification',
      persistVerification: true,
    });
    const stateAfterSeal = await readProductReleaseRegistryState(harness.registryFile);
    if (stateAfterSeal.status !== 'ok') throw new Error(stateAfterSeal.reason);
    expect(stateAfterSeal.unverifiedTargets).toEqual([]);

    /* Negative control: once sealed, a non-deterministic rebuild of v1.0.1 must refuse. */
    await rm(v2Layout.releaseRoot, { recursive: true, force: true });
    await git(v2Layout.repositoryRoot, 'worktree', 'prune');
    await expect(prepareRelease(harness.optionsFor(v2Sha, 'auto'))).rejects.toThrow(
      'product-artifact-conflict: linux-x64',
    );
  }, 180_000);
});
