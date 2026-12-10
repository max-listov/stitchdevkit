import { expect, test } from 'bun:test';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  assertSingleCommandDeployConfig,
  defineReleaseDeployConfig,
} from '../src/contract/deploy-config.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { resolveRequestedPlan } from '../src/runner/auto-deploy.ts';
import { runDeployCli } from '../src/runner/deploy.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

test('missing graph refuses before calendar publication, index, gates or remote work', async () => {
  const fixture = await createLoopbackDeployFixture();
  const manifest = path.join(fixture.projectRoot, 'package.json');
  await writeFile(
    manifest,
    JSON.stringify({ ...(await Bun.file(manifest).json()), version: '2026.10.07.1' }),
  );
  await writeFile(
    path.join(fixture.projectRoot, 'CHANGELOG.md'),
    '## Unreleased\n\nCorrect the application response before activation.\n\n## 2026.10.07.1\n\nInitial application version.\n',
  );
  await git(fixture.projectRoot, 'add', 'package.json', 'CHANGELOG.md');
  await git(fixture.projectRoot, 'commit', '-m', 'fixture calendar version');
  await git(fixture.projectRoot, 'tag', 'v2026.10.07.1');
  await appendFile(
    path.join(fixture.projectRoot, 'scripts/runner.ts'),
    '\n// changed shipping input\n',
  );
  await git(fixture.projectRoot, 'add', 'scripts/runner.ts');
  await git(fixture.projectRoot, 'commit', '-m', 'fixture pending application change');
  fixture.config.project = boundReleaseProject({
    ...fixture.config.project,
    productRelease: {
      unit: ReleaseUnitSchema.parse({
        id: 'fixture-app',
        kind: 'application',
        manifest: 'package.json',
        tagPrefix: 'v',
        changelog: 'CHANGELOG.md',
        shippingPaths: ['scripts'],
        targets: ['fixture-app'],
        members: [],
        versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
      }),
      registryFile: path.join(fixture.root, 'products.json'),
      target: 'fixture-app',
    },
  });
  const { componentGraph, ...incomplete } = fixture.config;
  expect(componentGraph).toBeDefined();
  const before = async () => ({
    head: await git(fixture.projectRoot, 'rev-parse', 'HEAD'),
    tags: await git(fixture.projectRoot, 'tag', '--list'),
    index: await readFile(path.join(fixture.projectRoot, '.git/index')),
    manifest: await readFile(path.join(fixture.projectRoot, 'package.json')),
    changelog: await readFile(path.join(fixture.projectRoot, 'CHANGELOG.md')),
    status: await git(fixture.projectRoot, 'status', '--porcelain=v1'),
  });
  const original = await before();
  try {
    const result = await runDeployCli(incomplete, ['--local', '--json']);
    expect(result?.status).toBe('failed');
    expect(result?.failure?.detail).toContain('requires componentGraph');
    expect(await before()).toEqual(original);
    await expect(
      resolveRequestedPlan(incomplete, {
        mode: 'direct',
        dirty: false,
        forceFull: false,
      }),
    ).rejects.toThrow('requires componentGraph');
    expect(await before()).toEqual(original);
    expect(() => assertSingleCommandDeployConfig(fixture.config)).not.toThrow();
    const invalid = await runDeployCli(fixture.config, [
      '--local',
      '--json',
      '--component',
      'not-declared',
    ]);
    expect(invalid?.status).toBe('failed');
    expect(invalid?.failure?.detail).toContain('unknown-target');
    expect(await before()).toEqual(original);
  } finally {
    process.exitCode = 0;
  }
}, 60_000);

test('defineReleaseDeployConfig infers omitted component outputs from owned processes while failing closed on explicit mismatches or empty overrides', async () => {
  const fixture = await createLoopbackDeployFixture();
  const baseGraph = fixture.config.componentGraph;
  expect(baseGraph).toBeDefined();
  if (!baseGraph) return;
  const processName = fixture.config.project.processes[0]?.name;
  const expectedOutputs = fixture.config.project.processes[0]?.outputs ?? [];
  expect(processName).toBeDefined();
  expect(expectedOutputs.length).toBeGreaterThan(0);

  /* Positive control: omitting `outputs` derives them from `project.processes[].outputs` without mutating input. */
  const rawComponent: {
    id: string;
    inputs: string[];
    gates: string[];
    builds: string[];
    processes: string[];
    probes: string[];
    dependencies: string[];
    outputs?: string[];
  } = {
    id: baseGraph.components[0]?.id ?? 'app',
    inputs: baseGraph.components[0]?.inputs ?? ['scripts/**'],
    gates: baseGraph.components[0]?.gates ?? [],
    builds: baseGraph.components[0]?.builds ?? [],
    processes: baseGraph.components[0]?.processes ?? [],
    probes: baseGraph.components[0]?.probes ?? [],
    dependencies: baseGraph.components[0]?.dependencies ?? [],
  };
  const inferred = defineReleaseDeployConfig({
    ...fixture.config,
    componentGraph: {
      ...baseGraph,
      components: [rawComponent],
    },
  });
  expect(inferred.componentGraph?.components[0]?.outputs).toEqual(expectedOutputs);
  expect(rawComponent.outputs).toBeUndefined();
  expect(() => assertSingleCommandDeployConfig(inferred)).not.toThrow();

  /* Negative control 1: explicit empty `outputs: []` still refuses. */
  expect(() =>
    defineReleaseDeployConfig({
      ...fixture.config,
      componentGraph: {
        ...baseGraph,
        components: [{ ...rawComponent, outputs: [] }],
      },
    }),
  ).toThrow('owns processes but declares no runtime outputs');

  /* Negative control 2: explicit mismatching `outputs` still refuses. */
  expect(() =>
    defineReleaseDeployConfig({
      ...fixture.config,
      componentGraph: {
        ...baseGraph,
        components: [{ ...rawComponent, outputs: ['different/output'] }],
      },
    }),
  ).toThrow('Component outputs differ from process declaration');

  /* Negative control 3: two processes in one component with differing outputs still refuse. */
  const firstProcess = fixture.config.project.processes[0];
  if (!firstProcess) return;
  const dualProject = boundReleaseProject({
    ...fixture.config.project,
    processes: [
      firstProcess,
      {
        ...firstProcess,
        name: `${firstProcess.name}-worker`,
        outputs: ['different/worker-dist'],
      },
    ],
  });
  expect(() =>
    defineReleaseDeployConfig({
      ...fixture.config,
      project: dualProject,
      componentGraph: {
        ...baseGraph,
        components: [
          {
            ...rawComponent,
            processes: [firstProcess.name, `${firstProcess.name}-worker`],
          },
        ],
      },
    }),
  ).toThrow(
    `Component outputs differ from process declaration: ${firstProcess.name}-worker`,
  );
});
