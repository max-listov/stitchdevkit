import { expect, test } from 'bun:test';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { prepareReleaseSources } from '../src/engine/stages/prepare-sources.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import {
  type NodeReleaseRunsReadResult,
  NodeReleaseRunsReadResultSchema,
  runNodeReleaseRunsRead,
} from '../src/node/release/runs-read-cli.ts';
import {
  ComponentGraphSchema,
  planComponentRelease,
} from '../src/plan/component-plan.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import { productOutputForProcess } from '../src/product/product-release-contract.ts';
import {
  initializeProductReleaseRegistry,
  readProductReleaseRegistry,
} from '../src/product/product-release-registry.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { projectVerifiedReleaseEvent } from '../src/release/verified-release-event.ts';
import { readProductionRuntimeManifest } from '../src/runtime/manifest.ts';
import { readActiveRuntimeManifestSet } from '../src/runtime/manifest-registry.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

async function version(root: string, version: string) {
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
    `## ${version}\n\nFix the supported application response.\n`,
  );
  await git(root, 'add', 'package.json', 'CHANGELOG.md');
  await git(root, 'commit', '-m', `version ${version}`);
  await git(root, 'tag', `v${version}`);
  await git(root, 'push', 'origin', 'main', `v${version}`);
  return git(root, 'rev-parse', 'HEAD');
}

test('engine preserves published version through failed activation, retry and rollback', async () => {
  const fixture = await manifestReleaseFixture();
  const registryFile = path.join(fixture.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);
  let failedSha: string | null = null;
  const supervisor = fixture.project.processSupervisor;
  const project = boundReleaseProject({
    ...fixture.project,
    retainedReleases: 3,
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
      }),
      registryFile,
      target: 'linux-x64',
    },
    processSupervisor: {
      ...supervisor,
      async activate(context, input) {
        const result = await supervisor.activate(context, input);
        if (input.bindings['fixture-api']?.sha === failedSha) {
          failedSha = null;
          throw new ProcessActivationFailure('product fixture activation failed', {
            ...result,
            servingGeneration: 'target',
          });
        }
        return result;
      },
    },
  });
  const firstSha = await version(fixture.publisherRoot, '1.0.0');
  const initial = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    sha: firstSha,
    invocationId: crypto.randomUUID(),
  });
  await runRelease(initial);
  const measuredProduct = (
    await readReleaseMetadata(createReleaseLayout(initial))
  ).artifactOperations.filter((operation) => operation.id.startsWith('product-'));
  expect(measuredProduct.map((operation) => operation.id)).toEqual([
    'product-preflight',
    'product-output-hashing',
    'product-publication',
  ]);
  expect(
    measuredProduct.every(
      (operation) => operation.durationMs >= 0 && operation.source === 'measured',
    ),
  ).toBe(true);
  const first = await readProductionRuntimeManifest(createReleaseLayout(initial));
  expect(first?.productRelease?.release.version).toBe('1.0.0');
  const firstContent = (await readReleaseMetadata(createReleaseLayout(initial)))
    .releaseContent;
  expect(firstContent).toMatchObject({
    status: 'declared',
    sha: firstSha,
    units: [
      {
        version: '1.0.0',
        notes: { status: 'declared', text: 'Fix the supported application response.' },
      },
    ],
  });
  const secondSha = await version(fixture.publisherRoot, '1.0.1');
  failedSha = secondSha;
  const next = ReleaseOptionsSchema.parse({
    ...initial,
    command: 'auto',
    sha: secondSha,
    invocationId: crypto.randomUUID(),
  });
  await expect(runRelease(next)).rejects.toThrow('product fixture activation failed');
  expect(await getActiveReleaseSha(createReleaseLayout(initial))).toBe(firstSha);
  expect(
    (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
  ).toBe(firstSha);
  const failed = await readReleaseMetadata(createReleaseLayout(next));
  expect(failed.productRelease?.release.version).toBe('1.0.1');
  const beforeRetry = await readProductReleaseRegistry(registryFile);
  await runRelease(next);
  expect(await readProductReleaseRegistry(registryFile)).toEqual(beforeRetry);
  const verified = await projectVerifiedReleaseEvent({
    receiptPath: createReleaseLayout(next).lifecycleReceiptPath,
  });
  if (!verified) throw new Error('fixture verified event missing');
  const stateRoot = path.join(fixture.root, 'node-observation');
  await registerNodeReleaseObservationSource({
    stateRoot,
    runtimeRoot: fixture.runtimeRoot,
    identity: verified.observation,
  });
  const native: NodeReleaseRunsReadResult[] = [];
  expect(
    await runNodeReleaseRunsRead({
      args: [],
      exporter: createNodeReleaseObservationExporter({
        stateRoot,
        catalogFile: path.join(fixture.root, 'absent-catalog.json'),
      }),
      write: (bytes) => {
        native.push(NodeReleaseRunsReadResultSchema.parse(JSON.parse(bytes)));
      },
    }),
  ).toBe(0);
  expect(native[0]?.exhausted).toBe(true);
  const completedRuns = native[0]?.runs.filter((run) => run.state === 'verified') ?? [];
  expect(
    completedRuns.map((run) => ({ sha: run.sha, content: run.releaseContent?.status })),
  ).toEqual(
    expect.arrayContaining([
      { sha: firstSha, content: 'declared' },
      { sha: secondSha, content: 'declared' },
    ]),
  );
  expect(completedRuns.find((run) => run.sha === firstSha)?.releaseContent).toEqual(
    firstContent,
  );
  expect(completedRuns.find((run) => run.sha === secondSha)?.verified).toBe(true);
  expect(
    (await readProductionRuntimeManifest(createReleaseLayout(next)))?.productRelease
      ?.release.version,
  ).toBe('1.0.1');
  expect(
    (
      await projectVerifiedReleaseEvent({
        receiptPath: createReleaseLayout(next).lifecycleReceiptPath,
      })
    )?.payload.productRelease?.release.version,
  ).toBe('1.0.1');
  const rollback = ReleaseOptionsSchema.parse({
    ...initial,
    command: 'rollback',
    expectedCurrent: secondSha,
    plan: undefined,
    invocationId: crypto.randomUUID(),
  });
  await runRelease(rollback);
  expect(await getActiveReleaseSha(createReleaseLayout(initial))).toBe(firstSha);
  expect(
    (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
  ).toBe(firstSha);
  expect(await readProductReleaseRegistry(registryFile)).toEqual(beforeRetry);
}, 120_000);

test('selective version carries the prior component SHA and digest, not the new logical SHA', async () => {
  const fixture = await manifestReleaseFixture();
  await Bun.write(
    path.join(fixture.publisherRoot, 'scripts/frontend-build.ts'),
    "await Bun.write('frontend-output', 'frontend');\n",
  );
  const ignored = await Bun.file(path.join(fixture.publisherRoot, '.gitignore')).text();
  await Bun.write(
    path.join(fixture.publisherRoot, '.gitignore'),
    `${ignored}frontend-output\n`,
  );
  await git(fixture.publisherRoot, 'add', '.gitignore', 'scripts/frontend-build.ts');
  const firstSha = await version(fixture.publisherRoot, '1.0.0');
  const registryFile = path.join(fixture.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);
  const commands = fixture.project.componentCommands;
  if (!commands) throw new Error('missing fixture commands');
  const project = boundReleaseProject({
    ...fixture.project,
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
      }),
      registryFile,
      target: 'linux-x64',
    },
    componentCommands: {
      gates: commands.gates,
      builds: {
        ...commands.builds,
        'frontend-build': { executable: 'bun', args: ['scripts/frontend-build.ts'] },
      },
    },
  });
  const graph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    ignoredPaths: [],
    universalGates: ['fixture-gate'],
    universalProbes: ['health'],
    databaseInputs: [],
    components: [
      {
        id: 'backend',
        inputs: ['scripts/build.ts'],
        dependencies: [],
        gates: [],
        builds: ['fixture-build'],
        outputs: ['build-output'],
        processes: ['fixture-api'],
        probes: [],
      },
      {
        id: 'frontend',
        inputs: ['scripts/frontend-build.ts'],
        dependencies: [],
        gates: [],
        builds: ['frontend-build'],
        outputs: ['frontend-output'],
        processes: [],
        probes: [],
      },
    ],
  });
  const plan = (forceFull: boolean, changedPath = 'scripts/frontend-build.ts') =>
    planComponentRelease({
      graph,
      forceFull,
      changedPaths: [changedPath],
      gateDefinitions: { 'fixture-gate': { phase: 'validate', dependsOn: [] } },
      buildDefinitions: {
        'fixture-build': { dependsOn: [] },
        'frontend-build': { dependsOn: [] },
      },
    });
  const first = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    sha: firstSha,
    plan: plan(true),
  });
  await runRelease(first);
  const original = (await readReleaseMetadata(createReleaseLayout(first))).productRelease;
  const nextSha = await version(fixture.publisherRoot, '1.0.1');
  const next = ReleaseOptionsSchema.parse({
    ...first,
    command: 'auto',
    sha: nextSha,
    plan: plan(false),
  });
  await runRelease(next);
  const metadata = await readReleaseMetadata(createReleaseLayout(next));
  expect(
    productOutputForProcess(
      metadata.productRelease?.artifacts[0]?.outputs ?? {},
      'build-output',
      'fixture-api',
    ),
  ).toEqual(
    productOutputForProcess(
      original?.artifacts[0]?.outputs ?? {},
      'build-output',
      'fixture-api',
    ),
  );
  expect(
    productOutputForProcess(
      metadata.productRelease?.artifacts[0]?.outputs ?? {},
      'build-output',
      'fixture-api',
    )?.sha,
  ).toBe(firstSha);
  expect(
    productOutputForProcess(
      metadata.productRelease?.artifacts[0]?.outputs ?? {},
      'frontend-output',
      'frontend',
    )?.sha,
  ).toBe(nextSha);
  expect(metadata.productRelease?.release.identity.sha).toBe(nextSha);
  await expect(
    prepareReleaseSources(ReleaseOptionsSchema.parse({ ...next, plan: plan(true) })),
  ).rejects.toThrow('candidate-composition-mismatch');
  expect((await readReleaseMetadata(createReleaseLayout(next))).productRelease).toEqual(
    metadata.productRelease,
  );
  const third = ReleaseOptionsSchema.parse({
    ...next,
    sha: await version(fixture.publisherRoot, '1.0.2'),
    plan: plan(false, 'scripts/build.ts'),
  });
  await runRelease(third);
  const copied = (await readReleaseMetadata(createReleaseLayout(third))).productRelease;
  expect(copied?.artifacts[0]?.outputs['frontend-output']).toEqual(
    metadata.productRelease?.artifacts[0]?.outputs['frontend-output'],
  );
  expect(
    productOutputForProcess(
      copied?.artifacts[0]?.outputs ?? {},
      'build-output',
      'fixture-api',
    )?.sha,
  ).toBe(third.sha);
}, 120_000);

test('changed published version refuses before candidate preparation or build', async () => {
  const fixture = await manifestReleaseFixture();
  const registryFile = path.join(fixture.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);
  const project = boundReleaseProject({
    ...fixture.project,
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
      }),
      registryFile,
      target: 'linux-x64',
    },
  });
  const first = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    sha: await version(fixture.publisherRoot, '1.0.0'),
  });
  await runRelease(first);
  await Bun.write(
    path.join(fixture.publisherRoot, 'scripts/build.ts'),
    "throw new Error('build must not run');\n",
  );
  await git(fixture.publisherRoot, 'add', 'scripts/build.ts');
  await git(fixture.publisherRoot, 'commit', '-m', 'changed supply without bump');
  await git(fixture.publisherRoot, 'push', 'origin', 'main');
  const next = ReleaseOptionsSchema.parse({
    ...first,
    sha: await git(fixture.publisherRoot, 'rev-parse', 'HEAD'),
  });
  await syncSource(next);
  await expect(prepareReleaseSources(next)).rejects.toThrow(
    'product-version-already-published',
  );
  expect(
    await Bun.file(
      path.join(createReleaseLayout(next).releaseRoot, 'build-output'),
    ).exists(),
  ).toBe(false);
  expect(await getActiveReleaseSha(createReleaseLayout(first))).toBe(first.sha);
}, 120_000);
