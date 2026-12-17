import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { readEnvironmentFileState } from '../src/build/environment-file-state.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { resolveDeploymentPlan } from '../src/deployment/plan.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { buildEnvironmentFileOf } from '../src/engine/output-environment-files.ts';
import { runRelease } from '../src/engine/release.ts';
import { resolveStableBuildPlan } from '../src/engine/stable-build-workspace.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../src/plan/component-plan-contract.ts';
import {
  readServingComposition,
  SERVING_COMPOSITION_PROJECTION,
  type ServingComposition,
  ServingCompositionSchema,
} from '../src/plan/serving-composition.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

/*
 * A build in place links the node's environment file into the candidate, and `next build` writes
 * what it reads there into its client and server bundles. A selective release chose what to build
 * by the paths a commit changed alone, so after an operator changed the file a release that
 * touched no frontend path kept serving the bundle built with the old values, and nothing said so.
 */

const FRONTEND_OUTPUT = 'apps/web/.next';
const BACKEND_OUTPUT = 'dist/backend';
const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);

/** What the serving projection prints, read only for the fields these tests judge. */
const ProjectionSchema = z.looseObject({
  environmentFile: z.unknown(),
  outputEnvironmentFiles: z.unknown(),
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

let errors: string[] = [];
let errorSpy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
  errors = [];
  errorSpy = spyOn(console, 'error').mockImplementation((...items: unknown[]) => {
    errors.push(items.map(String).join(' '));
  });
});
afterEach(() => {
  errorSpy?.mockRestore();
});

/** A project with a backend that runs a process and a Next frontend that only builds. */
async function twoComponentProject(input: { buildMode?: 'portable-artifact' } = {}) {
  const fixture = await createReleaseFixture();
  await mkdir(path.join(fixture.publisherRoot, 'docs'), { recursive: true });
  await writeFile(path.join(fixture.publisherRoot, 'docs/operator.md'), 'operator\n');
  await git(fixture.publisherRoot, 'add', 'docs/operator.md');
  await commit(fixture.publisherRoot, 'docs: operator');
  const docsSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  await mkdir(path.join(fixture.publisherRoot, 'packages/backend'), { recursive: true });
  await writeFile(
    path.join(fixture.publisherRoot, 'packages/backend/index.ts'),
    'export {}\n',
  );
  await git(fixture.publisherRoot, 'add', 'packages/backend/index.ts');
  await commit(fixture.publisherRoot, 'feat: backend change');
  const backendSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  const project = boundReleaseProject({
    ...fixture.project,
    ...(input.buildMode ? { buildMode: input.buildMode } : {}),
    processes: fixture.project.processes.map((process) => ({
      ...process,
      outputs: [BACKEND_OUTPUT],
    })),
    componentCommands: {
      gates: {
        quality: {
          executable: 'bun',
          args: ['-e', "console.log('quality')"],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: {
        'backend-build': { executable: 'bun', args: ['-e', "console.log('backend')"] },
        'frontend-build': { executable: 'bun', args: ['-e', "console.log('frontend')"] },
      },
    },
    probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
  });
  const config = defineReleaseDeployConfig({
    project,
    projectRoot: fixture.publisherRoot,
    artifactRoot: path.join(fixture.root, 'artifacts'),
    runnerEntrypoint: path.join(fixture.publisherRoot, 'runner.ts'),
    componentGraph: {
      schemaVersion: 2,
      ignoredPaths: ['docs/**'],
      universalGates: ['quality'],
      universalProbes: ['health'],
      databaseInputs: ['bun.lock'],
      components: [
        {
          id: 'backend',
          inputs: ['packages/backend/**'],
          builds: ['backend-build'],
          outputs: [BACKEND_OUTPUT],
          processes: ['fixture-api'],
        },
        {
          id: 'frontend',
          inputs: ['packages/frontend/**'],
          builds: ['frontend-build'],
          outputs: [FRONTEND_OUTPUT],
          processes: [],
        },
      ],
    },
  });
  /** What the serving release says about itself, with the environment files its outputs saw. */
  const composition = (
    outputEnvironmentFiles?: ServingComposition['outputEnvironmentFiles'],
  ): ServingComposition =>
    ServingCompositionSchema.parse({
      releaseSha: fixture.sha,
      processes: {
        'fixture-api': {
          sha: fixture.sha,
          releaseRoot: path.join(fixture.runtimeRoot, 'releases', fixture.sha),
          outputs: { [BACKEND_OUTPUT]: 'c'.repeat(64) },
          generationDigest: null,
        },
      },
      ...(outputEnvironmentFiles ? { outputEnvironmentFiles } : {}),
    });
  const plan = (request: {
    targetSha: string;
    recorded?: ServingComposition['outputEnvironmentFiles'];
    current: string;
    requestedComponents?: string[];
  }) =>
    resolveDeploymentPlan({
      config,
      activeSha: fixture.sha,
      targetSha: request.targetSha,
      servingComposition: composition(request.recorded),
      environmentFile: request.current,
      ...(request.requestedComponents
        ? { requestedComponents: request.requestedComponents }
        : {}),
    });
  /** Whether the candidate of `plan` builds at the stable Next workspace or reuses that output. */
  const buildsNextOutput = (sealed: ComponentReleasePlan) =>
    resolveStableBuildPlan(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        sha: backendSha,
        project,
        plan: sealed,
      }),
      createReleaseLayout(fixture.options),
    ) !== null;
  return { fixture, docsSha, backendSha, plan, buildsNextOutput };
}

describe('a selective plan and the environment file its reused outputs were built with', () => {
  test('an unchanged file reuses the frontend as before, and a changed one rebuilds it and says why', async () => {
    const f = await twoComponentProject();
    const recorded = { [BACKEND_OUTPUT]: OLD, [FRONTEND_OUTPUT]: OLD };

    const unchanged = await f.plan({ targetSha: f.backendSha, recorded, current: OLD });
    expect(unchanged?.kind).toBe('selective');
    expect(unchanged?.components).toEqual(['backend']);
    expect(unchanged?.reusedOutputs).toEqual([FRONTEND_OUTPUT]);
    expect(unchanged?.environmentFileRebuilds).toBeUndefined();
    expect(errors.filter((line) => line.includes('environment file'))).toEqual([]);
    if (!unchanged) throw new Error('no plan');
    expect(f.buildsNextOutput(unchanged)).toBeFalse();

    const changed = await f.plan({ targetSha: f.backendSha, recorded, current: NEW });
    expect(changed?.components).toEqual(['backend', 'frontend']);
    expect(changed?.builds).toEqual(['backend-build', 'frontend-build']);
    expect(changed?.reusedOutputs).toEqual([]);
    expect(changed?.environmentFileRebuilds).toEqual([
      { component: 'frontend', cause: 'changed', rebuilt: true },
    ]);
    expect(errors).toContain(
      `→ environment file ${f.fixture.environmentFile} changed since the build of frontend that would be reused: rebuilding it`,
    );
    if (!changed) throw new Error('no plan');
    expect(f.buildsNextOutput(changed)).toBeTrue();
    /* Nothing of the file but its path reaches the plan or what it says. */
    expect(JSON.stringify(changed)).not.toContain(NEW);
    expect(errors.join('\n')).not.toContain(NEW);
  });

  test('a commit that changes no runtime path is not a no-op when only the file changed', async () => {
    const f = await twoComponentProject();
    const recorded = { [BACKEND_OUTPUT]: NEW, [FRONTEND_OUTPUT]: OLD };
    const control = await f.plan({
      targetSha: f.docsSha,
      recorded: { [BACKEND_OUTPUT]: NEW, [FRONTEND_OUTPUT]: NEW },
      current: NEW,
    });
    expect(control?.kind).toBe('no-op');
    const changed = await f.plan({ targetSha: f.docsSha, recorded, current: NEW });
    expect(changed?.kind).toBe('selective');
    expect(changed?.components).toEqual(['frontend']);
    expect(changed?.reusedOutputs).toEqual([BACKEND_OUTPUT]);
    expect(changed?.reason).toContain('the environment file changed');
  });

  test('an output built without the link is reused whatever the file holds', async () => {
    const f = await twoComponentProject();
    const plan = await f.plan({
      targetSha: f.backendSha,
      recorded: { [BACKEND_OUTPUT]: OLD, [FRONTEND_OUTPUT]: 'not-linked' },
      current: NEW,
    });
    expect(plan?.components).toEqual(['backend']);
    expect(plan?.reusedOutputs).toEqual([FRONTEND_OUTPUT]);
    expect(plan?.environmentFileRebuilds).toBeUndefined();
  });

  test('a serving release with no record is rebuilt when the project builds in place, and not when it builds a portable artifact', async () => {
    const inPlace = await twoComponentProject();
    const unrecorded = await inPlace.plan({
      targetSha: inPlace.backendSha,
      current: OLD,
    });
    expect(unrecorded?.components).toEqual(['backend', 'frontend']);
    expect(unrecorded?.environmentFileRebuilds).toEqual([
      { component: 'frontend', cause: 'unrecorded', rebuilt: true },
    ]);
    expect(errors).toContain(
      `→ no record of the environment file ${inPlace.fixture.environmentFile} the build of frontend saw that would be reused: rebuilding it`,
    );

    const portable = await twoComponentProject({ buildMode: 'portable-artifact' });
    const reused = await portable.plan({ targetSha: portable.backendSha, current: NEW });
    expect(reused?.components).toEqual(['backend']);
    expect(reused?.reusedOutputs).toEqual([FRONTEND_OUTPUT]);
    expect(reused?.environmentFileRebuilds).toBeUndefined();
  });

  test('an explicit selection keeps its strict set and says how to rebuild what it keeps', async () => {
    const f = await twoComponentProject();
    const plan = await f.plan({
      targetSha: f.backendSha,
      recorded: { [BACKEND_OUTPUT]: OLD, [FRONTEND_OUTPUT]: OLD },
      current: NEW,
      requestedComponents: ['backend'],
    });
    expect(plan?.components).toEqual(['backend']);
    expect(plan?.reusedOutputs).toEqual([FRONTEND_OUTPUT]);
    expect(plan?.environmentFileRebuilds).toEqual([
      { component: 'frontend', cause: 'changed', rebuilt: false },
    ]);
    expect(errors).toContain(
      `→ environment file ${f.fixture.environmentFile} changed since the build of frontend, which the explicit selection keeps serving: add --component frontend to rebuild it`,
    );
  });
});

describe('what a release records about the environment file its outputs were built with', () => {
  test('a release records the digest its build saw, a reused output keeps the record of its build, and the serving projection says both', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    await runRelease(fixture.options);
    const initial = await readReleaseMetadata(createReleaseLayout(fixture.options));
    expect(initial.outputEnvironmentFiles).toEqual({
      'build-output': sha256('FIXTURE=true\n'),
    });
    const serving = await readServingComposition(fixture.runtimeRoot);
    expect(serving?.outputEnvironmentFiles).toEqual(initial.outputEnvironmentFiles);

    const releaseFile = path.join(fixture.runtimeRoot, 'current', '.release.json');
    const project = async () => {
      const run = await runProcess(
        [
          process.execPath,
          '-e',
          SERVING_COMPOSITION_PROJECTION,
          releaseFile,
          fixture.environmentFile,
        ],
        fixture.root,
      );
      expect(run.exitCode).toBe(0);
      return ProjectionSchema.parse(JSON.parse(run.stdout));
    };
    const before = await project();
    expect(before.environmentFile).toBe(sha256('FIXTURE=true\n'));
    expect(before.outputEnvironmentFiles).toEqual(initial.outputEnvironmentFiles);
    /* The projection carries the file's digest and no byte of what it holds. */
    expect(JSON.stringify(before)).not.toContain('FIXTURE=true');
    await writeFile(fixture.environmentFile, 'FIXTURE=changed\n');
    expect((await project()).environmentFile).toBe(sha256('FIXTURE=changed\n'));
    expect(await readEnvironmentFileState(fixture.environmentFile)).toBe(
      sha256('FIXTURE=changed\n'),
    );

    /* A selective candidate built after the change: its own output saw the new file, the reused one the old. */
    await writeFile(path.join(fixture.publisherRoot, 'backend-change.ts'), 'export {}\n');
    await git(fixture.publisherRoot, 'add', 'backend-change.ts');
    await commit(fixture.publisherRoot, 'feat: selective backend release');
    await git(fixture.publisherRoot, 'push', 'origin', 'main');
    const targetSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const components = fixture.project.componentCommands;
    if (!components) throw new Error('the fixture declares no component commands');
    const project2 = boundReleaseProject({
      ...fixture.project,
      processes: fixture.project.processes.map((one) => ({
        ...one,
        outputs: ['backend-output'],
      })),
      componentCommands: {
        gates: components.gates,
        builds: {
          'backend-build': {
            executable: 'bun',
            args: ['-e', "await Bun.write('backend-output', 'backend')"],
          },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha: targetSha,
      project: project2,
      plan: ComponentReleasePlanSchema.parse({
        schemaVersion: 5,
        kind: 'selective',
        reason: 'backend-only fixture',
        changedPaths: ['backend-change.ts'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: ['backend'],
        gates: ['fixture-gate'],
        builds: ['backend-build'],
        outputs: ['backend-output'],
        reusedOutputs: ['build-output'],
        processes: ['fixture-api'],
        processOutputs: { 'fixture-api': ['backend-output'] },
        probes: [],
        databaseImpact: false,
      }),
    });
    await syncSource(options);
    await prepareRelease(options);
    expect(
      (await readReleaseMetadata(createReleaseLayout(options))).outputEnvironmentFiles,
    ).toEqual({
      'backend-output': sha256('FIXTURE=changed\n'),
      'build-output': sha256('FIXTURE=true\n'),
    });
  }, 120_000);

  test('a build that changes the environment file while it runs is refused, naming the file', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        gates: fixture.project.componentCommands?.gates ?? {},
        builds: {
          'fixture-build': {
            executable: 'bun',
            args: [
              '-e',
              `require('node:fs').appendFileSync(${JSON.stringify(fixture.environmentFile)},'LATE=1\\n');await import('./scripts/build.ts');`,
            ],
          },
        },
      },
    });
    await expect(
      runRelease(ReleaseOptionsSchema.parse({ ...fixture.options, project })),
    ).rejects.toThrow(
      `The environment file ${fixture.environmentFile} changed while the candidate was built`,
    );
  }, 120_000);

  test('a build that never sees the file records not-linked', async () => {
    const fixture = await createReleaseFixture();
    const portable = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: boundReleaseProject({
        ...fixture.project,
        buildMode: 'portable-artifact',
      }),
    });
    const layout = createReleaseLayout(fixture.options);
    expect(await buildEnvironmentFileOf(portable, layout)).toBe('not-linked');
    expect(await buildEnvironmentFileOf(fixture.options, layout)).toBe(
      sha256('FIXTURE=true\n'),
    );
  });
});

describe('records written before the environment file was recorded', () => {
  test('parse, and project to the same composition they always did', async () => {
    const fixture = await createReleaseFixture();
    await runRelease(fixture.options);
    const layout = createReleaseLayout(fixture.options);
    const { outputEnvironmentFiles: _recorded, ...older } =
      await readReleaseMetadata(layout);
    await writeFile(layout.metadataPath, JSON.stringify(older));
    expect((await readReleaseMetadata(layout)).outputEnvironmentFiles).toBeUndefined();
    const composition = await readServingComposition(fixture.runtimeRoot);
    expect(composition).not.toBeNull();
    expect(Object.keys(composition ?? {})).toEqual(['releaseSha', 'processes']);
    expect(fixtureReleasePlan.environmentFileRebuilds).toBeUndefined();
  }, 120_000);
});
