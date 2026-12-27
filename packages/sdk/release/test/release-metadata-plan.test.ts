import { expect, test } from 'bun:test';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import { resolveDeploymentPlan } from '../src/deployment/plan.ts';
import { planRevisionPublication } from '../src/node/revision/revision-publication.ts';
import type { ComponentGraph } from '../src/plan/component-plan.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { ServingCompositionSchema } from '../src/plan/serving-composition.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createSuiteAdoptionFixture } from './suite-adoption-fixture.ts';

/**
 * A calendar release pins its version in the unit manifest and dates the unit changelog, so
 * those two paths are in every release. Owned by no component, they are release metadata: as
 * inputs they would be unclassified, and a backend-only fix would rebuild the frontend. Judged
 * on both paths a plan takes — against the active SHA alone, and against the serving revision
 * of each process.
 */
test('what the release writes about itself does not publish components nobody changed', async () => {
  const fixture = await createSuiteAdoptionFixture();
  const root = fixture.publisherRoot;
  const manifest = JSON.parse(await Bun.file(path.join(root, 'package.json')).text());
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({
      ...manifest,
      version: '2026.11.04.1',
      dependencies: { zod: '3.0.0' },
    }),
  );
  await git(root, 'add', '-A');
  await git(root, 'commit', '-m', 'test: a process still serving an older manifest');
  const older = await git(root, 'rev-parse', 'HEAD');
  await Bun.write(path.join(root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({ ...manifest, version: '2026.11.05.1' }),
  );
  await git(root, 'add', '-A');
  await git(root, 'commit', '-m', 'test: the release before');
  const active = await git(root, 'rev-parse', 'HEAD');
  const release = async (
    message: string,
    change: {
      backend?: boolean;
      frontend?: boolean;
      dependencies?: boolean;
      control?: boolean;
    },
  ) => {
    await git(root, 'checkout', '-q', '--detach', active);
    await Bun.write(
      path.join(root, 'CHANGELOG.md'),
      `# Changelog\n\n## 2026.11.05.2 — 2026-11-05\n\n- ${message}\n`,
    );
    await Bun.write(
      path.join(root, 'package.json'),
      JSON.stringify({
        ...manifest,
        version: '2026.11.05.2',
        ...(change.dependencies ? { dependencies: { zod: '4.0.0' } } : {}),
      }),
    );
    if (change.backend)
      await Bun.write(
        path.join(root, 'packages/backend/index.ts'),
        `export const backend = '${message}';\n`,
      );
    if (change.control)
      await Bun.write(
        path.join(root, 'scripts/release/project-config.ts'),
        `export const probeTimeoutMs = ${message.length * 1_000};\n`,
      );
    if (change.frontend)
      await Bun.write(
        path.join(root, 'packages/frontend/index.ts'),
        `export const frontend = '${message}';\n`,
      );
    await git(root, 'add', '-A');
    await git(root, 'commit', '-m', `test: ${message}`);
    return git(root, 'rev-parse', 'HEAD');
  };
  const graph = fixture.config.componentGraph;
  if (!graph) throw new Error('the fixture declares a component graph');
  const configWith = (components: ComponentGraph['components']) =>
    defineReleaseDeployConfig({
      ...fixture.config,
      project: boundReleaseProject({
        ...fixture.config.project,
        productRelease: {
          registryFile: path.join(fixture.root, 'product-releases.json'),
          target: 'fixture',
          unit: {
            id: 'fixture',
            kind: 'application',
            manifest: 'package.json',
            tagPrefix: 'v',
            changelog: 'CHANGELOG.md',
            shippingPaths: ['packages', 'package.json'],
            targets: ['fixture'],
            members: [],
            versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          },
        },
      }),
      componentGraph: { ...graph, components },
    });
  const declared = configWith(graph.components);
  const runtimeRoot = releaseRuntimeRoot(declared.project);
  const servingFrom = (sha: string, releaseSha = active) =>
    ServingCompositionSchema.parse({
      releaseSha,
      processes: {
        'fixture-api': {
          sha,
          releaseRoot: path.join(runtimeRoot, 'releases', sha),
          outputs: { 'dist/backend': 'a'.repeat(64) },
          generationDigest: null,
        },
      },
    });
  const plans = async (config: typeof declared, targetSha: string) => [
    await resolveDeploymentPlan({ config, activeSha: active, targetSha }),
    await resolveDeploymentPlan({
      config,
      activeSha: active,
      targetSha,
      servingComposition: servingFrom(active),
    }),
  ];

  const backendFix = await release('backend fix', { backend: true });
  for (const plan of await plans(declared, backendFix)) {
    expect(plan?.kind).toBe('selective');
    expect(plan?.selection?.published).toEqual(['backend']);
    expect(plan?.builds).toEqual(['backend-build']);
    expect(plan?.databaseImpact).toBe(false);
    expect(plan?.controlPlanePaths).toEqual([]);
    expect(plan?.releaseMetadataPaths).toEqual(['CHANGELOG.md', 'package.json']);
  }

  /*
   * The pinned version is in every calendar release, so as a control-plane path it would forbid
   * every expedited publication from deferring a gate the project declared deferrable. A real
   * control-plane edit beside it still forbids it.
   */
  const deferrable = defineReleaseDeployConfig({
    ...declared,
    project: boundReleaseProject({
      ...declared.project,
      componentCommands: {
        builds: declared.project.componentCommands?.builds ?? {},
        gates: {
          quality: {
            executable: 'bun',
            args: ['-e', "console.log('quality')"],
            phase: 'validate',
            dependsOn: [],
            deferrable: true,
          },
        },
      },
    }),
  });
  const expedite = async (targetSha: string) =>
    planRevisionPublication({
      source: { kind: 'committed', sha: targetSha },
      policy: 'expedited',
      reason: 'Publish a bounded backend correction',
      releasePlan: await resolveDeploymentPlan({
        config: deferrable,
        activeSha: active,
        targetSha,
      }).then((plan) => {
        if (!plan) throw new Error('the fixture plans a release');
        return plan;
      }),
    });
  expect((await expedite(backendFix)).omittedGates).toEqual(['quality']);
  /*
   * A plan sealed before the field existed carries the metadata among its control-plane paths and
   * no field of its own; it reads back as sealed, under the same digest.
   */
  const { releaseMetadataPaths: metadata = [], ...current } = (await expedite(backendFix))
    .releasePlan;
  const sealedBefore = {
    ...current,
    controlPlanePaths: [...current.controlPlanePaths, ...metadata].sort(),
  };
  const reread = ComponentReleasePlanSchema.parse(sealedBefore);
  expect(reread.controlPlanePaths).toEqual(['CHANGELOG.md', 'package.json']);
  expect(Object.hasOwn(reread, 'releaseMetadataPaths')).toBe(false);
  expect(canonicalDigest(reread)).toBe(canonicalDigest(sealedBefore));
  const machinery = await release('backend fix with its release configuration', {
    backend: true,
    control: true,
  });
  expect((await expedite(machinery)).releasePlan.controlPlanePaths).toEqual([
    'scripts/release/project-config.ts',
  ]);
  expect(await expedite(machinery)).toMatchObject({
    plannedGates: ['quality'],
    executedGates: ['quality'],
    omittedGates: [],
  });

  /* A manifest edit beyond its version is an input, with the version pinned beside it. */
  const dependency = await release('dependency', { backend: true, dependencies: true });
  for (const plan of await plans(declared, dependency)) {
    expect(plan?.kind).toBe('full');
    expect(plan?.reason).toBe('an unclassified path requires a fail-closed full release');
    expect(plan?.releaseMetadataPaths).toEqual(['CHANGELOG.md']);
  }

  /* Only the release's own record moved: there is nothing to publish. */
  const notes = await release('notes', {});
  for (const plan of await plans(declared, notes)) expect(plan?.kind).toBe('no-op');

  /* An application that serves its changelog declares it, and is published when it moves. */
  const frontendFix = await release('frontend fix', { frontend: true });
  const servesChangelog = configWith(
    graph.components.map((one) =>
      one.id === 'backend' ? { ...one, inputs: [...one.inputs, 'CHANGELOG.md'] } : one,
    ),
  );
  for (const plan of await plans(servesChangelog, frontendFix)) {
    expect(plan?.kind).toBe('full');
    expect(plan?.selection?.affected).toEqual(['backend', 'frontend']);
    expect(plan?.releaseMetadataPaths).toEqual(['package.json']);
  }

  /* Declared as read but owned by nobody is still a path no component answers for. */
  const readOnly = configWith(
    graph.components.map((one) =>
      one.id === 'backend' ? { ...one, runtimeInputs: ['CHANGELOG.md'] } : one,
    ),
  );
  for (const plan of await plans(readOnly, backendFix)) {
    expect(plan?.kind).toBe('full');
    expect(plan?.reason).toBe('an unclassified path requires a fail-closed full release');
  }

  /*
   * Metadata against the active SHA is not metadata against every serving revision: the process
   * still serves a manifest whose dependencies the fix changed, so the manifest is an input.
   */
  const behind = await resolveDeploymentPlan({
    config: declared,
    activeSha: active,
    targetSha: backendFix,
    servingComposition: servingFrom(older),
  });
  expect(behind?.kind).toBe('full');
  expect(behind?.releaseMetadataPaths).toEqual(['CHANGELOG.md']);

  /*
   * Adopting root `package.json` as the application release manifest from an active SHA where
   * `package.json` had no `version` (for example, moving from `release.json`) leaves
   * `package.json` as a regular changed path instead of failing planning with a schema error,
   * including on `forceFull` and `servingComposition` paths.
   */
  await git(root, 'checkout', '-q', '--detach', active);
  const { version: _removedVersion, ...unversionedManifest } = manifest;
  await Bun.write(path.join(root, 'package.json'), JSON.stringify(unversionedManifest));
  await Bun.write(
    path.join(root, 'release.json'),
    JSON.stringify({ version: '2026.11.05.1' }),
  );
  await git(root, 'add', '-A');
  await git(
    root,
    'commit',
    '-m',
    'test: active release with unversioned root package.json',
  );
  const unversionedActive = await git(root, 'rev-parse', 'HEAD');
  await Bun.write(
    path.join(root, 'package.json'),
    JSON.stringify({ ...unversionedManifest, version: '2026.11.05.2' }),
  );
  await git(root, 'rm', '-q', 'release.json');
  await git(root, 'add', '-A');
  await git(
    root,
    'commit',
    '-m',
    'test: move product release version into root package.json',
  );
  const migratedTarget = await git(root, 'rev-parse', 'HEAD');
  for (const plan of [
    await resolveDeploymentPlan({
      config: declared,
      activeSha: unversionedActive,
      targetSha: migratedTarget,
    }),
    await resolveDeploymentPlan({
      config: declared,
      activeSha: unversionedActive,
      targetSha: migratedTarget,
      servingComposition: servingFrom(unversionedActive, unversionedActive),
    }),
    await resolveDeploymentPlan({
      config: declared,
      activeSha: unversionedActive,
      targetSha: migratedTarget,
      servingComposition: servingFrom(unversionedActive, unversionedActive),
      forceFull: true,
    }),
  ]) {
    expect(plan?.kind).toBe('full');
    expect(plan?.releaseMetadataPaths).toBeUndefined();
    expect(plan?.changedPaths).toContain('package.json');
  }
}, 120_000);
