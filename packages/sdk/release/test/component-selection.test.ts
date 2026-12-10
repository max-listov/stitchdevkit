import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import type { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertServingComposition } from '../src/engine/serving-composition-admission.ts';
import {
  ComponentGraphSchema,
  planComponentRelease,
  type ReleaseGateDefinitionSchema,
} from '../src/plan/component-plan.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { classifyReleaseControlPlanePaths } from '../src/plan/control-plane-impact.ts';
import {
  readServingComposition,
  SERVING_COMPOSITION_PROJECTION,
} from '../src/plan/serving-composition.ts';
import { classifyReleaseMetadataPaths } from '../src/release/metadata-impact.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { parsePlanRequest } from '../src/transports/plan-request.ts';
import {
  deployPlanIntentArgument,
  parseDeployRequest,
} from '../src/transports/schemas.ts';

type ReleaseGateDefinition = z.infer<typeof ReleaseGateDefinitionSchema>;

const tempRoot = temporaryRoots();
const graph = ComponentGraphSchema.parse({
  schemaVersion: 2,
  universalGates: ['quality'],
  universalProbes: ['public-ready'],
  databaseInputs: ['backend/db/**'],
  components: [
    {
      id: 'backend',
      inputs: ['backend/**'],
      gates: ['backend-test'],
      builds: ['backend-build'],
      outputs: ['out/backend'],
      processes: ['api', 'worker'],
    },
    {
      id: 'web',
      inputs: ['web/**', 'scripts/release/next-start.ts'],
      gates: ['web-test'],
      builds: ['web-build'],
      outputs: ['out/web', 'scripts/release/next-start.ts'],
      processes: ['web'],
    },
    {
      id: 'tma',
      inputs: ['tma/**', 'scripts/release/next-start.ts'],
      gates: ['tma-test'],
      builds: ['tma-build'],
      outputs: ['out/tma', 'scripts/release/next-start.ts'],
      processes: ['tma'],
    },
    {
      id: 'desktop',
      inputs: ['desktop/**'],
      publication: {
        kind: 'application',
        enabled: false,
        readiness: 'unavailable',
        reason: 'desktop channel is not enabled',
      },
    },
  ],
});
const gateDefinitions: Record<string, ReleaseGateDefinition> = Object.fromEntries(
  ['quality', 'backend-test', 'web-test', 'tma-test'].map((id) => [
    id,
    { phase: 'validate', dependsOn: [] },
  ]),
);
const plan = (paths: string[], requestedComponents?: string[]) =>
  planComponentRelease({
    graph,
    changedPaths: paths,
    requestedComponents,
    gateDefinitions,
  });

test('repeatable component flags survive plan, deploy and dispatch with one strict set', () => {
  const args = ['--component', 'web', '--component', 'backend', '--component', 'web'];
  const deploy = parseDeployRequest(args);
  const read = parsePlanRequest(args);
  expect(deploy.components).toEqual(['backend', 'web']);
  expect(read.components).toEqual(deploy.components);
  expect(deployPlanIntentArgument(deploy)).toBe('--component backend --component web');
  expect(() => parseDeployRequest([...args, '--force-full'])).toThrow();
  expect(() => parsePlanRequest([...args, '--force-full'])).toThrow();
  expect(() => plan([], [])).toThrow();
  expect(() => plan([], ['not-declared'])).toThrow('unknown-target');
  expect(() => plan([], ['desktop'])).toThrow('target-not-publishable');
  expect(() => plan(['not-owned.ts'], ['web'])).toThrow('unclassified-runtime-input');
});

test('checks include affected applications without expanding publication or database mutation', () => {
  const selected = plan(
    ['backend/api.ts', 'backend/db/pending.sql', 'web/page.ts'],
    ['web'],
  );
  expect(selected.components).toEqual(['web']);
  expect(selected.selection?.affected).toEqual(['backend', 'web']);
  expect(selected.selection?.checks).toEqual(['backend', 'web']);
  expect(selected.selection?.published).toEqual(['web']);
  expect(selected.selection?.retained).toEqual(['backend', 'tma']);
  expect(selected.builds).toEqual(['web-build']);
  expect(selected.gates).toEqual(['backend-test', 'quality', 'web-test']);
  expect(selected.databaseImpact).toBeFalse();
  expect(selected.selection?.liveMutations).toEqual({
    processes: ['web'],
    database: false,
    content: [],
    channels: [],
  });
  expect(plan(['backend/db/pending.sql'], ['backend', 'web']).databaseImpact).toBeTrue();
});

test('an affected retained API dependency refuses instead of publishing it implicitly', () => {
  const linked = ComponentGraphSchema.parse({
    ...graph,
    components: graph.components.map((one) =>
      one.id === 'web' ? { ...one, dependencies: ['backend'] } : one,
    ),
  });
  expect(() =>
    planComponentRelease({
      graph: linked,
      gateDefinitions,
      changedPaths: ['backend/api.ts', 'web/page.ts'],
      requestedComponents: ['web'],
    }),
  ).toThrow('retained-dependency-unverified');
  expect(
    planComponentRelease({
      graph: linked,
      gateDefinitions,
      changedPaths: ['backend/api.ts'],
      requestedComponents: ['backend', 'web'],
    }).components,
  ).toEqual(['backend', 'web']);
});

test('a runtime launcher outranks its parent tooling directory and retains the other launcher root', () => {
  const changedPaths = ['scripts/release/next-start.ts'];
  const controlPlanePaths = classifyReleaseControlPlanePaths({
    projectRoot: '/project',
    runnerEntrypoint: '/project/scripts/release/runner.ts',
    changedPaths,
    runtimeInputs: changedPaths,
  });
  expect(controlPlanePaths).toEqual([]);
  const automatic = planComponentRelease({
    graph,
    gateDefinitions,
    changedPaths,
    controlPlanePaths,
  });
  expect(automatic.components).toEqual(['tma', 'web']);
  const webOnly = plan(changedPaths, ['web']);
  expect(webOnly.processes).toEqual(['web']);
  expect(webOnly.reusedOutputs).toContain('scripts/release/next-start.ts');
  expect(webOnly.outputs).toContain('scripts/release/next-start.ts');
});

test('shared check nodes and disabled targets are not application publishers; unavailable execution refuses', () => {
  const shared = ComponentGraphSchema.parse({
    ...graph,
    components: [...graph.components, { id: 'shared', inputs: ['shared/**'] }],
  });
  const all = planComponentRelease({
    graph: shared,
    gateDefinitions,
    changedPaths: [],
    forceFull: true,
  });
  expect(all.components).toEqual(['backend', 'tma', 'web']);
  expect(all.selection?.disabled.desktop).toBe('desktop channel is not enabled');
  const unavailable = ComponentGraphSchema.parse({
    ...graph,
    components: graph.components.map((one) =>
      one.id === 'web'
        ? {
            ...one,
            publication: {
              kind: 'application',
              enabled: true,
              readiness: 'unavailable',
              reason: 'builder is unavailable',
            },
          }
        : one,
    ),
  });
  for (const request of [
    { changedPaths: ['web/page.ts'] },
    { changedPaths: [], forceFull: true },
    { changedPaths: [], requestedComponents: ['web'] },
  ])
    expect(() =>
      planComponentRelease({ graph: unavailable, gateDefinitions, ...request }),
    ).toThrow('execution-unavailable');
});

test('release metadata is the version field and the unit changelog, unless a component claims them', async () => {
  const root = await tempRoot('version-impact-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Release');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  const commit = async (manifest: unknown) => {
    await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
    await git(root, 'add', 'package.json');
    await git(root, 'commit', '-m', 'fixture manifest');
    return git(root, 'rev-parse', 'HEAD');
  };
  const unit = ReleaseUnitSchema.parse({
    id: 'fixture',
    kind: 'application',
    manifest: 'package.json',
    tagPrefix: 'v',
    changelog: 'CHANGELOG.md',
    shippingPaths: ['web'],
    targets: ['fixture'],
    members: [],
    versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
  });
  const first = await commit({
    version: '2026.10.07.1',
    dependencies: { zod: '4.0.0' },
    scripts: { build: 'bun build.ts' },
    workspaces: ['packages/*'],
  });
  const stamp = await commit({
    version: '2026.10.07.2',
    dependencies: { zod: '4.0.0' },
    scripts: { build: 'bun build.ts' },
    workspaces: ['packages/*'],
  });
  const unowned = { components: [] };
  const owning = (field: 'inputs' | 'runtimeInputs', glob: string) => ({
    components: [
      {
        id: 'web',
        inputs: field === 'inputs' ? [glob] : ['web/**'],
        ...(field === 'runtimeInputs' ? { runtimeInputs: [glob] } : {}),
      },
    ],
  });
  expect(
    await classifyReleaseMetadataPaths({
      root,
      from: first,
      to: stamp,
      paths: ['CHANGELOG.md', 'package.json', 'web/page.ts'],
      unit,
      graph: unowned,
    }),
  ).toEqual(['CHANGELOG.md', 'package.json']);
  /*
   * A changelog is claimed by either declaration; a manifest only by `runtimeInputs`, because
   * an `inputs` glob covers a member manifest without reading its version.
   */
  const claims: Array<
    [field: 'inputs' | 'runtimeInputs', owned: string, left: string[]]
  > = [
    ['inputs', 'CHANGELOG.md', ['package.json']],
    ['runtimeInputs', 'CHANGELOG.md', ['package.json']],
    ['inputs', 'package.json', ['CHANGELOG.md', 'package.json']],
    ['runtimeInputs', 'package.json', ['CHANGELOG.md']],
  ];
  for (const [field, owned, left] of claims)
    expect(
      await classifyReleaseMetadataPaths({
        root,
        from: first,
        to: stamp,
        paths: ['CHANGELOG.md', 'package.json'],
        unit,
        graph: owning(field, owned),
      }),
    ).toEqual(left);
  expect(
    await classifyReleaseMetadataPaths({
      root,
      from: first,
      to: stamp,
      paths: ['CHANGELOG.md', 'package.json'],
      unit: undefined,
      graph: unowned,
    }),
  ).toEqual([]);
  for (const fields of [
    { dependencies: { zod: '4.1.0' } },
    { scripts: { build: 'bun another.ts' } },
    { workspaces: ['apps/*'] },
  ]) {
    const next = await commit({
      version: '2026.10.07.3',
      dependencies: { zod: '4.0.0' },
      scripts: { build: 'bun build.ts' },
      workspaces: ['packages/*'],
      ...fields,
    });
    expect(
      await classifyReleaseMetadataPaths({
        root,
        from: first,
        to: next,
        paths: ['package.json'],
        unit,
        graph: unowned,
      }),
    ).toEqual([]);
  }

  const commitRaw = async (text: string) => {
    await writeFile(path.join(root, 'package.json'), text);
    await git(root, 'add', 'package.json');
    await git(root, 'commit', '-m', 'fixture raw manifest');
    return git(root, 'rev-parse', 'HEAD');
  };
  const withoutVersion = await commit({
    dependencies: { zod: '4.0.0' },
    scripts: { build: 'bun build.ts' },
    workspaces: ['packages/*'],
  });
  const numericVersion = await commit({
    version: 1,
    dependencies: { zod: '4.0.0' },
    scripts: { build: 'bun build.ts' },
    workspaces: ['packages/*'],
  });
  const emptyVersion = await commit({
    version: '',
    dependencies: { zod: '4.0.0' },
    scripts: { build: 'bun build.ts' },
    workspaces: ['packages/*'],
  });
  const arrayManifest = await commitRaw('["not-an-object"]');
  const nullManifest = await commitRaw('null');
  const primitiveManifest = await commitRaw('42');
  const invalidJson = await commitRaw('{not-json');
  const nonMetadataPairs: ReadonlyArray<[string, string]> = [
    [withoutVersion, first],
    [first, withoutVersion],
    [numericVersion, first],
    [emptyVersion, first],
    [arrayManifest, first],
    [nullManifest, first],
    [primitiveManifest, first],
    [invalidJson, first],
    [first, invalidJson],
  ];
  for (const [fromSha, toSha] of nonMetadataPairs) {
    expect(
      await classifyReleaseMetadataPaths({
        root,
        from: fromSha,
        to: toSha,
        paths: ['package.json'],
        unit,
        graph: unowned,
      }),
    ).toEqual([]);
  }
  const suiteWithMember = ReleaseUnitSchema.parse({
    id: 'suite-fixture',
    kind: 'suite',
    manifest: 'package.json',
    tagPrefix: 'v',
    changelog: 'CHANGELOG.md',
    shippingPaths: ['packages'],
    targets: ['suite-fixture'],
    members: ['packages/member/package.json'],
    zeroMajorBreaking: 'minor',
  });
  await mkdir(path.join(root, 'packages/member'), { recursive: true });
  await writeFile(
    path.join(root, 'packages/member/package.json'),
    JSON.stringify({ name: 'member' }),
  );
  await git(root, 'add', 'packages/member/package.json');
  await git(root, 'commit', '-m', 'member without version');
  const memberWithoutVersion = await git(root, 'rev-parse', 'HEAD');
  await writeFile(
    path.join(root, 'packages/member/package.json'),
    JSON.stringify({ name: 'member', version: '1.0.0' }),
  );
  await git(root, 'add', 'packages/member/package.json');
  await git(root, 'commit', '-m', 'member with version');
  const memberWithVersion = await git(root, 'rev-parse', 'HEAD');
  expect(
    await classifyReleaseMetadataPaths({
      root,
      from: memberWithoutVersion,
      to: memberWithVersion,
      paths: ['packages/member/package.json'],
      unit: suiteWithMember,
      graph: unowned,
    }),
  ).toEqual([]);
  /* A manifest absent from `from` (non-zero `git show`) is skipped cleanly rather than throwing. */
  expect(
    await classifyReleaseMetadataPaths({
      root,
      from: first,
      to: memberWithVersion,
      paths: ['packages/member/package.json'],
      unit: suiteWithMember,
      graph: unowned,
    }),
  ).toEqual([]);
});

test('serving projection excludes environment values and a changed activation map invalidates admission', async () => {
  const root = await tempRoot('serving-map-');
  const file = path.join(root, 'current', '.release.json');
  const binding = {
    sha: 'a'.repeat(40),
    releaseRoot: path.join(root, 'releases', 'a'.repeat(40)),
    outputs: { 'out/web': 'b'.repeat(64) },
    runtimeGeneration: { digest: 'c'.repeat(64) },
    releaseEnvironment: { PRIVATE_FIXTURE: 'must-not-leave-host' },
  };
  const record = {
    sha: 'd'.repeat(40),
    processActivationIntent: null,
    processActivation: { bindings: { web: binding } },
  };
  await Bun.write(file, JSON.stringify(record));
  const expected = await readServingComposition(root);
  if (!expected) throw new Error('missing fixture');
  const projection = await runProcess(
    [process.execPath, '-e', SERVING_COMPOSITION_PROJECTION, file],
    root,
  );
  const bytes = projection.stdout;
  expect(projection.exitCode).toBe(0);
  expect(bytes).not.toContain('PRIVATE_FIXTURE');
  expect(bytes).not.toContain('must-not-leave-host');
  expect(canonicalDigest(JSON.parse(bytes))).toBe(canonicalDigest(expected));
  await expect(
    assertServingComposition({ runtimeRoot: root, expected }),
  ).resolves.toBeUndefined();
  await Bun.write(
    file,
    JSON.stringify({
      ...record,
      processActivation: { bindings: { web: { ...binding, sha: 'e'.repeat(40) } } },
    }),
  );
  await expect(assertServingComposition({ runtimeRoot: root, expected })).rejects.toThrow(
    'serving-composition-changed',
  );
});

test('sealed selection cannot hide live mutations or expand the requested publication set', () => {
  const plan = planComponentRelease({
    graph,
    changedPaths: ['web/index.ts'],
    requestedComponents: ['web'],
    gateDefinitions,
  });
  for (const patch of [
    { databaseImpact: true },
    { processes: ['api', 'web'] },
    { components: ['backend', 'web'] },
    { contentActions: ['catalog'] },
  ])
    expect(
      ComponentReleasePlanSchema.safeParse({ ...plan, ...patch }).success,
    ).toBeFalse();
  expect(
    ComponentGraphSchema.safeParse({
      ...graph,
      components: [
        { ...graph.components[0], dependencies: ['web'] },
        { ...graph.components[1], dependencies: ['backend'] },
      ],
    }).success,
  ).toBeFalse();
});
