import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  NodeRunProgressSnapshotSchema,
  readNodeQueue,
  readNodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { requireProcessSync, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { runSemanticCli } from '../../quality/src/cli-run.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import {
  formatRunProgressEnvironment,
  NodeRunProgressSchema,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
  RUN_PROGRESS_SCHEMA,
} from '../../src/run-progress-contract.ts';
import { accountRunProgressRoot } from '../../src/run-progress-store.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { runEveryReleaseGate } from '../src/plan/gate-execution.ts';
import { admitRun } from '../src/run/admission.ts';
import { withNamedRun } from '../src/run/named-run.ts';
import { readNamedRunSnapshot } from '../src/run/named-run-observation.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const QUALITY_PACKAGE_ROOT = path.resolve(import.meta.dir, '../../quality');
const WORKSPACE_TSC = path.resolve(devkitPackageRoot, '../..', 'node_modules/.bin/tsc');

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function managedNode(): Promise<{
  profileFile: string;
  stateRoot: string;
  progressRoot: string;
}> {
  const stateRoot = await tempRoot('run-progress-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeNodeSettings(path.dirname(profileFile), {
    'run-budget': { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
    places: 1,
  });
  return {
    profileFile,
    stateRoot,
    progressRoot: path.join(stateRoot, 'run-progress'),
  };
}

async function createQualityProjectFixture(projectName: string): Promise<string> {
  const root = await tempRoot('run-progress-quality-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(WORKSPACE_TSC, path.join(root, 'node_modules/.bin/tsc'));
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: `example/${projectName}`,
        project: projectName,
        policy: 'own-private',
      },
      rules: {
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
      },
    }),
  );
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: projectName, private: true, type: 'module' }),
  );
  await writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { noEmit: true, types: [] },
      include: ['src/**/*.ts'],
    }),
  );
  await writeFile(path.join(root, 'src', 'index.ts'), 'console.log(1);\n');
  requireProcessSync(['git', 'init', '-q', '-b', 'main'], root);
  return root;
}

async function createGateProjectFixture(
  projectId: string,
  commands: Record<
    string,
    { script: string; dependsOn?: string[]; phase?: 'prepare' | 'validate' }
  >,
) {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    id: projectId,
    componentCommands: {
      gates: Object.fromEntries(
        Object.entries(commands).map(([id, spec]) => [
          id,
          {
            executable: process.execPath,
            args: ['-e', spec.script],
            dependsOn: spec.dependsOn ?? [],
            phase: spec.phase ?? 'validate',
          },
        ]),
      ),
      builds: {},
    },
  });
  return { root: fixture.root, project };
}

describe('node run progress observation (run-progress/v1)', () => {
  test('publishes live step transitions, previous successful durations on the second run, and retention expiry', async () => {
    const { profileFile, progressRoot } = await managedNode();
    let tick = Date.parse('2026-11-28T07:00:00.000Z');
    const clock = () => new Date(tick);
    const plan = [
      { name: 'policy', wave: 1 },
      { name: 'biome', wave: 2 },
      { name: 'semantic scan', wave: 3 },
    ];

    const first = await openRunProgress({
      environment: {},
      kind: 'quality',
      label: 'quality-check',
      project: 'sample-app',
      steps: plan,
      progressRoot,
      visibility: 'group',
      now: clock,
    });
    expect(first.id).not.toBeNull();

    await first.startStep('policy');
    const atStep1 = NodeRunProgressSnapshotSchema.parse(
      await readNodeRunProgress({ profileFile, now: clock }),
    );
    expect(atStep1.status).toBe('ok');
    if (atStep1.status !== 'ok') return;
    expect(atStep1.runs).toHaveLength(1);
    const live1 = atStep1.runs[0];
    expect(live1?.status).toBe('running');
    expect(live1?.currentStep).toEqual({
      name: 'policy',
      number: 1,
      of: 3,
      wave: 1,
      startedAt: '2026-11-28T07:00:00.000Z',
    });
    expect(live1?.previousSuccess).toBeNull();

    tick += 1_500;
    await first.finishStep('policy', 'passed');
    await first.startStep('biome');

    const atStep2 = await readNodeRunProgress({ profileFile, now: clock });
    expect(atStep2.status).toBe('ok');
    if (atStep2.status !== 'ok') return;
    const live2 = atStep2.runs[0];
    expect(live2?.completedSteps).toBe(1);
    expect(live2?.currentStep).toEqual({
      name: 'biome',
      number: 2,
      of: 3,
      wave: 2,
      startedAt: '2026-11-28T07:00:01.500Z',
    });
    expect(live2?.steps[0]).toMatchObject({
      name: 'policy',
      status: 'passed',
      durationMs: 1_500,
    });

    tick += 4_200;
    await first.finishStep('biome', 'passed');
    await first.startStep('semantic scan');
    tick += 9_300;
    await first.finishStep('semantic scan', 'passed');
    await first.finish('passed');

    /* After the first run: no prior successful run existed before it. */
    const afterFirst = await readNodeRunProgress({ profileFile, now: clock });
    expect(afterFirst.status).toBe('ok');
    if (afterFirst.status !== 'ok') return;
    expect(afterFirst.runs[0]).toMatchObject({
      id: first.id,
      status: 'passed',
      failedStep: null,
      currentStep: null,
      durationMs: 15_000,
      previousSuccess: null,
    });

    /* Second run of the same project and plan carries the first run's step durations. */
    tick += 10_000;
    const second = await openRunProgress({
      environment: {},
      kind: 'quality',
      label: 'quality-check',
      project: 'sample-app',
      steps: plan,
      progressRoot,
      visibility: 'group',
      now: clock,
    });
    await second.startStep('policy');
    tick += 1_200;
    await second.finishStep('policy', 'passed');
    await second.startStep('biome');
    tick += 3_800;
    await second.finishStep('biome', 'passed');
    await second.startStep('semantic scan');
    tick += 8_000;
    await second.finishStep('semantic scan', 'passed');
    await second.finish('passed');

    const afterSecond = await readNodeRunProgress({ profileFile, now: clock });
    expect(afterSecond.status).toBe('ok');
    if (afterSecond.status !== 'ok') return;
    const secondRun = afterSecond.runs.find((run) => run.id === second.id);
    expect(secondRun?.previousSuccess).toEqual({
      completedAt: '2026-11-28T07:00:15.000Z',
      totalDurationMs: 15_000,
      steps: [
        { name: 'policy', wave: 1, durationMs: 1_500 },
        { name: 'biome', wave: 2, durationMs: 4_200 },
        { name: 'semantic scan', wave: 3, durationMs: 9_300 },
      ],
    });

    /* A different project or a different plan does not inherit sample-app's durations. */
    const otherProject = await openRunProgress({
      environment: {},
      kind: 'quality',
      label: 'quality-check',
      project: 'other-app',
      steps: plan,
      progressRoot,
      visibility: 'group',
      now: clock,
    });
    await otherProject.finish('passed');
    const differentPlan = await openRunProgress({
      environment: {},
      kind: 'quality',
      label: 'quality-check',
      project: 'sample-app',
      steps: [{ name: 'policy', wave: 1 }],
      progressRoot,
      visibility: 'group',
      now: clock,
    });
    await differentPlan.finish('passed');

    const isolation = await readNodeRunProgress({ profileFile, now: clock });
    expect(isolation.status).toBe('ok');
    if (isolation.status !== 'ok') return;
    expect(
      isolation.runs.find((run) => run.id === otherProject.id)?.previousSuccess,
    ).toBeNull();
    expect(
      isolation.runs.find((run) => run.id === differentPlan.id)?.previousSuccess,
    ).toBeNull();

    /* Retention expiry: finished runs disappear once the retention window passes. */
    tick += 16 * 60_000;
    const expired = await readNodeRunProgress({ profileFile, now: clock });
    expect(expired).toEqual({
      status: 'ok',
      observedAt: new Date(tick).toISOString(),
      runs: [],
      unplannedFailures: [],
    });
  });

  test('quality check executor publishes passed history, failed step on negative control, and preserves last success', async () => {
    const { profileFile, progressRoot } = await managedNode();
    const projectRoot = await createQualityProjectFixture('quality-progress-app');
    const envWithProgress = {
      [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
        root: progressRoot,
        runId: null,
        parentId: null,
        admissionId: null,
        namedRunId: null,
        label: null,
        project: null,
        scope: null,
        visibility: 'group',
      }),
    };
    const sink = { out: () => {}, err: () => {} };

    /* First green run: establishes history, previousSuccess is null. */
    const firstCode = await runSemanticCli(['check'], {
      cwd: projectRoot,
      packageRoot: QUALITY_PACKAGE_ROOT,
      environment: envWithProgress,
      ...sink,
    });
    expect(firstCode).toBe(0);
    const snap1 = await readNodeRunProgress({ profileFile });
    expect(snap1.status).toBe('ok');
    if (snap1.status !== 'ok') return;
    expect(snap1.runs).toHaveLength(1);
    const run1 = snap1.runs[0];
    expect(run1?.kind).toBe('quality');
    expect(run1?.project).toBe('quality-progress-app');
    expect(run1?.status).toBe('passed');
    expect(run1?.failedStep).toBeNull();
    expect(run1?.previousSuccess).toBeNull();
    expect(run1?.steps.map((step) => step.name)).toEqual([
      'declared source',
      'semantic scan',
      'typescript coverage',
      'import boundary',
      'evidence',
      'document blocks',
      'document media',
      'document status',
      'document ids',
      'works',
      'document headers',
      'document reviews',
      'live numbers',
      'changelog',
    ]);

    /* Negative control: a broken TypeScript coverage file fails `typescript coverage` and records it. */
    await writeFile(
      path.join(projectRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, types: [] },
        include: ['src/only-this.ts'],
      }),
    );
    const failedCode = await runSemanticCli(['check'], {
      cwd: projectRoot,
      packageRoot: QUALITY_PACKAGE_ROOT,
      environment: envWithProgress,
      ...sink,
    });
    expect(failedCode).toBe(1);
    const snap2 = await readNodeRunProgress({ profileFile });
    expect(snap2.status).toBe('ok');
    if (snap2.status !== 'ok') return;
    const failedRun = snap2.runs.find((run) => run.id !== run1?.id);
    expect(failedRun?.status).toBe('failed');
    expect(failedRun?.failedStep).toBe('typescript coverage');
    expect(failedRun?.previousSuccess).not.toBeNull();
    expect(failedRun?.previousSuccess?.steps.map((step) => step.name)).toEqual([
      'declared source',
      'semantic scan',
      'typescript coverage',
      'import boundary',
      'evidence',
      'document blocks',
      'document media',
      'document status',
      'document ids',
      'works',
      'document headers',
      'document reviews',
      'live numbers',
      'changelog',
    ]);

    /* Fix the config and run again: previousSuccess still comes from run 1, not the failed run 2. */
    await writeFile(
      path.join(projectRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, types: [] },
        include: ['src/**/*.ts'],
      }),
    );
    const thirdCode = await runSemanticCli(['check'], {
      cwd: projectRoot,
      packageRoot: QUALITY_PACKAGE_ROOT,
      environment: envWithProgress,
      ...sink,
    });
    expect(thirdCode).toBe(0);
    const snap3 = await readNodeRunProgress({ profileFile });
    expect(snap3.status).toBe('ok');
    if (snap3.status !== 'ok') return;
    const run3 = snap3.runs.find(
      (run) => run.id !== run1?.id && run.id !== failedRun?.id,
    );
    expect(run3?.status).toBe('passed');
    expect(run1?.finishedAt).not.toBeNull();
    expect(run3?.previousSuccess?.completedAt).toBe(run1?.finishedAt ?? '');
  });

  test('gate runner publishes wave progress live while gates run, and names the failed gate on error', async () => {
    const { profileFile, progressRoot } = await managedNode();
    const workDir = await tempRoot('run-progress-gates-');
    const wave1Ready = path.join(workDir, 'wave1.ready');
    const wave1Release = path.join(workDir, 'wave1.go');
    const wave2Ready = path.join(workDir, 'wave2.ready');
    const wave2Release = path.join(workDir, 'wave2.go');

    const waitScript = (readyFile: string, goFile: string) =>
      `import { existsSync, writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(readyFile)}, '1'); while (!existsSync(${JSON.stringify(goFile)})) { await Bun.sleep(20); }`;

    const { root: gateRoot, project } = await createGateProjectFixture('wave-demo', {
      lint: { script: waitScript(wave1Ready, wave1Release), phase: 'validate' },
      unit: { script: 'process.exit(0)', phase: 'validate' },
      e2e: {
        script: waitScript(wave2Ready, wave2Release),
        dependsOn: ['lint', 'unit'],
        phase: 'validate',
      },
    });

    const admissionId = randomUUID();
    const env = {
      [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
        root: progressRoot,
        runId: admissionId,
        parentId: null,
        admissionId,
        namedRunId: null,
        label: 'wave-gate',
        project: 'wave-demo',
        scope: { unit: 'devkit-run-0123456789ab.scope', manager: 'system' },
        visibility: 'group',
      }),
    };

    const runningGates = runEveryReleaseGate({
      project,
      projectRoot: gateRoot,
      env,
    });

    try {
      await until(
        async () => await Bun.file(wave1Ready).exists(),
        15_000,
        'wave 1 gate started',
      );
      /* Progress is flushed after the gate starts, so the reader waits for the step it names. */
      const duringWave1 = await untilRead(
        () => readNodeRunProgress({ profileFile }),
        (read) => read.status === 'ok' && read.runs[0]?.currentStep?.name === 'lint',
        15_000,
        'wave 1 progress names lint',
      );
      expect(duringWave1.status).toBe('ok');
      if (duringWave1.status !== 'ok') return;
      expect(duringWave1.runs).toHaveLength(1);
      const wave1Run = duringWave1.runs[0];
      expect(wave1Run?.id).toBe(admissionId);
      expect(wave1Run?.admissionId).toBe(admissionId);
      expect(wave1Run?.label).toBe('wave-gate');
      expect(wave1Run?.scope).toEqual({
        unit: 'devkit-run-0123456789ab.scope',
        manager: 'system',
      });
      expect(wave1Run?.totalSteps).toBe(3);
      expect(wave1Run?.totalWaves).toBe(2);
      expect(wave1Run?.currentStep).toMatchObject({
        name: 'lint',
        wave: 1,
        of: 3,
      });

      await writeFile(wave1Release, 'go');
      await until(
        async () => await Bun.file(wave2Ready).exists(),
        15_000,
        'wave 2 gate started',
      );

      const duringWave2 = await untilRead(
        () => readNodeRunProgress({ profileFile }),
        (read) => read.status === 'ok' && read.runs[0]?.currentStep?.name === 'e2e',
        15_000,
        'wave 2 progress names e2e',
      );
      expect(duringWave2.status).toBe('ok');
      if (duringWave2.status !== 'ok') return;
      const wave2Run = duringWave2.runs[0];
      expect(wave2Run?.completedSteps).toBe(2);
      expect(wave2Run?.currentStep).toMatchObject({
        name: 'e2e',
        number: 3,
        of: 3,
        wave: 2,
      });

      await writeFile(wave2Release, 'go');
      await runningGates;
    } finally {
      await writeFile(wave1Release, 'go').catch(() => undefined);
      await writeFile(wave2Release, 'go').catch(() => undefined);
      await runningGates.catch(() => undefined);
    }

    const afterPass = await readNodeRunProgress({ profileFile });
    expect(afterPass.status).toBe('ok');
    if (afterPass.status !== 'ok') return;
    expect(afterPass.runs[0]).toMatchObject({
      id: admissionId,
      status: 'passed',
      failedStep: null,
      completedSteps: 3,
      currentStep: null,
    });

    /* Negative control: failing gate in wave 2 reports status='failed' and failedStep='broken-e2e'. */
    const { root: redRoot, project: redProject } = await createGateProjectFixture(
      'wave-demo',
      {
        lint: { script: 'process.exit(0)' },
        'broken-e2e': { script: 'process.exit(2)', dependsOn: ['lint'] },
      },
    );
    const redId = randomUUID();
    await expect(
      runEveryReleaseGate({
        project: redProject,
        projectRoot: redRoot,
        env: {
          [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
            root: progressRoot,
            runId: redId,
            parentId: null,
            admissionId: redId,
            namedRunId: null,
            label: 'red-gate',
            project: 'wave-demo',
            scope: null,
            visibility: 'group',
          }),
        },
      }),
    ).rejects.toThrow('Release gate wave 2 failed');

    const afterRed = await readNodeRunProgress({ profileFile });
    expect(afterRed.status).toBe('ok');
    if (afterRed.status !== 'ok') return;
    const redRun = afterRed.runs.find((run) => run.id === redId);
    expect(redRun).toMatchObject({
      id: redId,
      status: 'failed',
      failedStep: 'broken-e2e',
      currentStep: null,
    });
    expect(redRun?.steps.find((step) => step.name === 'lint')?.status).toBe('passed');
    expect(redRun?.steps.find((step) => step.name === 'broken-e2e')?.status).toBe(
      'failed',
    );
  });

  test('joins admission and named-run IDs, and links nested child progress without clobbering the parent', async () => {
    const { profileFile, stateRoot, progressRoot } = await managedNode();
    const probe = {
      probeOwner: probeWhere((pid) => pid === process.pid),
      readProcessIdentity: identity,
    };
    const held = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'project-gate',
      place: {
        project: 'linked-app',
        unit: 'devkit-run-abcdef012345.scope',
        manager: 'system',
      },
      ...probe,
    });
    if (held.status !== 'admitted') throw new Error('expected free admission');
    try {
      const queue = await readNodeQueue({ profileFile, ...probe });
      expect(queue.status).toBe('ok');
      if (queue.status !== 'ok') return;
      expect(queue.holders[0]?.id).toBe(held.admissionId);

      const outerEnv = {
        [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
          root: progressRoot,
          runId: held.admissionId,
          parentId: null,
          admissionId: held.admissionId,
          namedRunId: null,
          label: 'project-gate',
          project: 'linked-app',
          scope: { unit: 'devkit-run-abcdef012345.scope', manager: 'system' },
          visibility: 'group',
        }),
      };
      const parent = await openRunProgress({
        kind: 'verify',
        label: 'gate',
        steps: [{ name: 'release:check', wave: 1 }],
        environment: outerEnv,
      });
      await parent.startStep('release:check');

      const child = await openRunProgress({
        kind: 'quality',
        label: 'quality-check',
        steps: [
          { name: 'semantic scan', wave: 1 },
          { name: 'typescript coverage', wave: 2 },
        ],
        environment: parent.childEnvironment(),
      });
      await child.startStep('semantic scan');

      const snap = await readNodeRunProgress({ profileFile, ...probe });
      expect(snap.status).toBe('ok');
      if (snap.status !== 'ok') return;
      expect(snap.runs).toHaveLength(2);
      const parentRecord = snap.runs.find((run) => run.id === held.admissionId);
      const childRecord = snap.runs.find((run) => run.parentId === held.admissionId);
      expect(parentRecord?.currentStep?.name).toBe('release:check');
      expect(childRecord?.admissionId).toBe(held.admissionId);
      expect(childRecord?.currentStep?.name).toBe('semantic scan');

      await child.finishStep('semantic scan', 'passed');
      await child.finishStep('typescript coverage', 'passed');
      await child.finish('passed');

      /* Finishing the child leaves the parent still running with its own plan intact. */
      const midSnap = await readNodeRunProgress({ profileFile, ...probe });
      expect(midSnap.status).toBe('ok');
      if (midSnap.status !== 'ok') return;
      expect(midSnap.runs.find((run) => run.id === held.admissionId)?.status).toBe(
        'running',
      );
      expect(midSnap.runs.find((run) => run.parentId === held.admissionId)?.status).toBe(
        'passed',
      );

      await parent.finishStep('release:check', 'passed');
      await parent.finish('passed');
    } finally {
      await held.release();
    }

    /* Unmanaged named run also forwards its ID and progress root to executors inside it. */
    const base = await tempRoot('named-run-progress-');
    const namedDir = path.join(base, 'named-runs');
    const namedProgressRoot = path.join(base, 'run-progress');
    await withNamedRun(
      { label: 'local-gate', projectId: 'local-app', directory: namedDir },
      async ({ environment }) => {
        const namedSnap = await readNamedRunSnapshot(namedDir);
        expect(namedSnap.status).toBe('ok');
        if (namedSnap.status !== 'ok') return;
        const namedId = namedSnap.runs[0]?.id;
        expect(namedId).toBeDefined();
        const session = await openRunProgress({
          kind: 'quality',
          label: 'quality-check',
          steps: [{ name: 'biome', wave: 1 }],
          environment: typeof environment === 'object' ? environment.declared : undefined,
        });
        await session.startStep('biome');
        const progressSnap = await readNodeRunProgress({
          progressRoot: namedProgressRoot,
        });
        expect(progressSnap.status).toBe('ok');
        if (progressSnap.status !== 'ok') return;
        expect(progressSnap.runs[0]).toMatchObject({
          id: namedId,
          namedRunId: namedId,
          project: 'local-app',
          label: 'local-gate',
          currentStep: { name: 'biome', number: 1, of: 1, wave: 1 },
        });
        await session.finishStep('biome', 'passed');
        await session.finish('passed');
      },
    );
  });

  test('reports dead running owners as aborted and unreadable or corrupt files as unavailable, never empty', async () => {
    const { profileFile, progressRoot } = await managedNode();
    const live = await openRunProgress({
      environment: {},
      kind: 'gate',
      label: 'crashed-gate',
      project: 'sample-app',
      steps: [{ name: 'test', wave: 1 }],
      progressRoot,
      visibility: 'group',
    });
    await live.startStep('test');

    /* Dead process -> status='aborted', currentStep=null. */
    const aborted = await readNodeRunProgress({
      profileFile,
      probeOwner: probeWhere(() => false),
    });
    expect(aborted.status).toBe('ok');
    if (aborted.status !== 'ok') return;
    expect(aborted.runs[0]).toMatchObject({
      id: live.id,
      status: 'aborted',
      currentStep: null,
    });

    /* Unverifiable process -> unavailable ('process-unavailable'). */
    const unverifiable = await readNodeRunProgress({
      profileFile,
      probeOwner: async () => ({ liveness: 'not-probed', identity: 'unavailable' }),
    });
    expect(unverifiable).toMatchObject({
      status: 'unavailable',
      reason: 'process-unavailable',
    });

    /* Corrupt JSON progress file -> unavailable ('record-invalid'), never empty. */
    const corruptId = randomUUID();
    await writeFile(path.join(progressRoot, `${corruptId}.json`), '{ broken json');
    expect(await readNodeRunProgress({ profileFile })).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });

    /* Schema-mismatched ID -> unavailable ('record-invalid'). */
    const wrongIdFile = path.join(progressRoot, `${corruptId}.json`);
    await writeFile(
      wrongIdFile,
      JSON.stringify({
        schema: RUN_PROGRESS_SCHEMA,
        process: await identity(process.pid),
        progress: {
          id: randomUUID(),
          parentId: null,
          admissionId: null,
          namedRunId: null,
          scope: null,
          project: null,
          label: 'bad',
          kind: 'gate',
          pid: process.pid,
          planDigest: 'a'.repeat(64),
          status: 'passed',
          startedAt: '2026-11-28T07:00:00.000Z',
          updatedAt: '2026-11-28T07:00:01.000Z',
          finishedAt: '2026-11-28T07:00:01.000Z',
          durationMs: 1000,
          totalSteps: 1,
          totalWaves: 1,
          completedSteps: 1,
          currentStep: null,
          failedStep: null,
          steps: [
            {
              name: 's',
              number: 1,
              wave: 1,
              status: 'passed',
              startedAt: '2026-11-28T07:00:00.000Z',
              finishedAt: '2026-11-28T07:00:01.000Z',
              durationMs: 1000,
            },
          ],
          previousSuccess: null,
        },
      }),
    );
    expect(await readNodeRunProgress({ profileFile })).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });

    /* Symlink inside progress directory -> unavailable ('store-unreadable'). */
    const linkRoot = await tempRoot('run-progress-link-');
    const target = path.join(linkRoot, 'target.txt');
    await writeFile(target, '{}');
    const linkDir = path.join(linkRoot, 'progress');
    await mkdir(linkDir);
    await symlink(target, path.join(linkDir, `${randomUUID()}.json`));
    expect(await readNodeRunProgress({ progressRoot: linkDir })).toMatchObject({
      status: 'unavailable',
      reason: 'store-unreadable',
    });

    /* Non-directory progressRoot -> unavailable ('store-unreadable'). */
    expect(await readNodeRunProgress({ progressRoot: target })).toMatchObject({
      status: 'unavailable',
      reason: 'store-unreadable',
    });

    /* Unreadable settings -> unavailable ('policy-unreadable'). */
    await writeFile(
      path.join(path.dirname(profileFile), NODE_SETTINGS_FILE),
      '{ invalid',
    );
    expect(await readNodeRunProgress({ profileFile })).toMatchObject({
      status: 'unavailable',
      reason: 'policy-unreadable',
    });
  });

  test('isolates test-profile release engine runs and DEVKIT_REFUSE_REAL_NODE_ROOT=1 from host run-progress', async () => {
    const hostProgressRoot = await tempRoot('run-progress-host-sim-');
    const fixtureNodeState = await tempRoot('run-progress-fixture-state-');
    const testProfileFile = await stagedProfile({
      ...baseProfile,
      nodeId: 'isolated-fixture-node',
      environment: 'test',
      stateRoot: fixtureNodeState,
    });
    const parentGateId = randomUUID();
    const simulatedHostEnv = formatRunProgressEnvironment({
      root: hostProgressRoot,
      runId: null,
      parentId: parentGateId,
      admissionId: parentGateId,
      namedRunId: null,
      label: 'outer-gate',
      project: 'consumer-app',
      scope: null,
      visibility: 'private',
    });

    /*
     * 1. A real runReleaseEngineCli invocation targeting a test node profile (environment: 'test',
     *    isolated stateRoot) must never write to the inherited host DEVKIT_RUN_PROGRESS root.
     */
    const fixture = await createReleaseFixture();
    const {
      processSupervisor: _supervisor,
      database: _database,
      runtime: _runtime,
      ...serializableProject
    } = fixture.project;
    const probeScript = `
      import { boundReleaseProject } from ${JSON.stringify(path.resolve(import.meta.dir, './fixtures/bound-release-project.ts'))};
      import { overrideReleaseCapacity } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/release/capacity.ts'))};
      import { runReleaseEngineCli } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/runner/runner.ts'))};
      overrideReleaseCapacity({ totalBytes: 1_000_000_000_000, freeBytes: 900_000_000_000 });
      const runtime = {
        id: 'fixture-runtime',
        inspect: async () => ({ name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) }),
        assertCurrent: async () => ({ name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) }),
      };
      const processSupervisor = {
        id: 'fixture-supervisor',
        capabilities: { targetBindingHandoff: true },
        inspect: async () => ({}),
        plan: async () => ({ 'fixture-api': { action: 'skip', reason: 'unselected' } }),
        activate: async () => ({ actions: { 'fixture-api': 'skip' }, after: {}, observation: 'complete', handoff: null }),
        assertHealthy: async () => {},
      };
      const project = boundReleaseProject({
        ...${JSON.stringify(serializableProject)},
        id: 'isolated-component-fixture',
        runtime,
        processSupervisor,
      });
      await runReleaseEngineCli(project, ${JSON.stringify(fixture.publisherRoot)}, [
        'rehearse',
        '--sha',
        ${JSON.stringify(fixture.sha)},
        '--process-mode',
        'filesystem',
        '--node-profile-file',
        ${JSON.stringify(testProfileFile)},
        '--runner-sha256',
        '0'.repeat(64),
        '--transport-run-id',
        'fixture-transport-run',
        '--plan',
        ${JSON.stringify(JSON.stringify({ ...fixtureReleasePlan, databaseImpact: false }))},
      ]);
    `;
    const engineRun = await runProcess(
      [process.execPath, '-e', probeScript],
      fixture.publisherRoot,
      {
        environment: Object.fromEntries(
          Object.entries({
            ...Bun.env,
            DEVKIT_REFUSE_REAL_NODE_ROOT: undefined,
            [RUN_PROGRESS_ENVIRONMENT]: simulatedHostEnv,
          }).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
      },
    );
    expect(engineRun.exitCode).toBe(0);
    expect(await readdir(hostProgressRoot)).toEqual([]);

    /*
     * 2. With DEVKIT_REFUSE_REAL_NODE_ROOT=1 and DEVKIT_RUN_PROGRESS pointing at the
     *    real host account run-progress directory — both without and with a synthetic
     *    DEVKIT_NODE_ROOT — openRunProgress never writes into the host run-progress directory.
     */
    const realAccountProgressRoot = await accountRunProgressRoot({});
    const beforeFiles = new Set(
      await readdir(realAccountProgressRoot).catch((): string[] => []),
    );
    const realHostEnv = formatRunProgressEnvironment({
      root: realAccountProgressRoot,
      runId: null,
      parentId: parentGateId,
      admissionId: null,
      namedRunId: parentGateId,
      label: 'real-outer-gate',
      project: 'consumer-app',
      scope: null,
      visibility: 'private',
    });
    const probeOpenNoop = `
      import { openRunProgress } from ${JSON.stringify(path.resolve(import.meta.dir, '../../src/run-progress.ts'))};
      const session = await openRunProgress({
        kind: 'gate',
        label: 'fixture-gate',
        project: 'fixture-app',
        steps: [{ name: 'unit', wave: 1 }],
      });
      if (session.id !== null) throw new Error('expected NOOP session under DEVKIT_REFUSE_REAL_NODE_ROOT=1');
      await session.startStep('unit');
      await session.finishStep('unit', 'passed');
      await session.finish('passed');
    `;
    const refusedHostProbe = await runProcess(
      [process.execPath, '-e', probeOpenNoop],
      fixture.root,
      {
        environment: Object.fromEntries(
          Object.entries({
            ...Bun.env,
            DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
            DEVKIT_NODE_ROOT: undefined,
            [RUN_PROGRESS_ENVIRONMENT]: realHostEnv,
          }).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
      },
    );
    expect(refusedHostProbe.exitCode).toBe(0);

    const syntheticNodeRoot = await tempRoot('run-progress-synthetic-node-');
    const refusedWithSyntheticNodeRoot = await runProcess(
      [process.execPath, '-e', probeOpenNoop],
      fixture.root,
      {
        environment: Object.fromEntries(
          Object.entries({
            ...Bun.env,
            DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
            DEVKIT_NODE_ROOT: syntheticNodeRoot,
            [RUN_PROGRESS_ENVIRONMENT]: realHostEnv,
          }).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
      },
    );
    expect(refusedWithSyntheticNodeRoot.exitCode).toBe(0);

    /*
     * 3. With a synthetic DEVKIT_NODE_ROOT and no inherited DEVKIT_RUN_PROGRESS,
     *    standalone progress stays rooted inside DEVKIT_NODE_ROOT rather than escaping
     *    to the host account directory.
     */
    const rootedStandaloneProbe = await runProcess(
      [
        process.execPath,
        '-e',
        `
          import { openRunProgress } from ${JSON.stringify(path.resolve(import.meta.dir, '../../src/run-progress.ts'))};
          const session = await openRunProgress({
            kind: 'gate',
            label: 'synthetic-node-gate',
            project: 'fixture-app',
            steps: [{ name: 'unit', wave: 1 }],
          });
          if (session.root === null || !session.root.startsWith(${JSON.stringify(syntheticNodeRoot)})) {
            throw new Error('expected progress rooted under synthetic DEVKIT_NODE_ROOT, got: ' + String(session.root));
          }
          await session.startStep('unit');
          await session.finishStep('unit', 'passed');
          await session.finish('passed');
        `,
      ],
      fixture.root,
      {
        environment: Object.fromEntries(
          Object.entries({
            ...Bun.env,
            DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
            DEVKIT_NODE_ROOT: syntheticNodeRoot,
            [RUN_PROGRESS_ENVIRONMENT]: undefined,
          }).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
      },
    );
    expect(rootedStandaloneProbe.exitCode).toBe(0);

    const afterFiles = await readdir(realAccountProgressRoot).catch((): string[] => []);
    expect(afterFiles.filter((file) => !beforeFiles.has(file))).toEqual([]);

    /* 4. Explicit opt-out DEVKIT_RUN_PROGRESS=off yields a NOOP session without writing. */
    const optedOut = await openRunProgress({
      kind: 'gate',
      label: 'opted-out',
      project: 'fixture-app',
      steps: [{ name: 'step', wave: 1 }],
      environment: { [RUN_PROGRESS_ENVIRONMENT]: RUN_PROGRESS_DISABLED },
    });
    expect(optedOut.id).toBeNull();
    expect(optedOut.root).toBeNull();

    /*
     * 5. Passing synthetic `environment: {}` (or `{ XDG_STATE_HOME }`) inside a process with
     *    `Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT === '1'` still yields NOOP_SESSION and
     *    writes 0 files to real host run-progress roots.
     */
    const syntheticEmpty = await openRunProgress({
      kind: 'verify',
      label: 'synthetic-empty',
      project: null,
      steps: [{ name: 'step', wave: 1 }],
      environment: {},
    });
    expect(syntheticEmpty.id).toBeNull();
    expect(syntheticEmpty.root).toBeNull();

    const syntheticXdg = await openRunProgress({
      kind: 'verify',
      label: 'synthetic-xdg',
      project: null,
      steps: [{ name: 'step', wave: 1 }],
      environment: { XDG_STATE_HOME: syntheticNodeRoot },
    });
    expect(syntheticXdg.id).toBeNull();
    expect(syntheticXdg.root).toBeNull();

    const refusedExplicitHostRoot = await openRunProgress({
      kind: 'verify',
      label: 'explicit-host-root',
      project: null,
      steps: [{ name: 'step', wave: 1 }],
      progressRoot: realAccountProgressRoot,
      environment: {},
    });
    expect(refusedExplicitHostRoot.id).toBeNull();
    expect(refusedExplicitHostRoot.root).toBeNull();
  });

  test('cwd is recorded by openRunProgress, backward-compatible when omitted, and quality check falls back to repositoryId', async () => {
    const { profileFile, progressRoot } = await managedNode();
    const explicitDir = await tempRoot('run-progress-cwd-');

    /* 1. openRunProgress writes explicit cwd and accepts null cwd. */
    const withCwd = await openRunProgress({
      environment: {},
      kind: 'gate',
      label: 'with-cwd',
      project: 'cwd-project',
      cwd: explicitDir,
      steps: [{ name: 'unit', wave: 1 }],
      progressRoot,
      visibility: 'group',
    });
    await withCwd.startStep('unit');
    await withCwd.finishStep('unit', 'passed');
    await withCwd.finish('passed');

    const withNullCwd = await openRunProgress({
      environment: {},
      kind: 'gate',
      label: 'null-cwd',
      project: 'cwd-project',
      cwd: null,
      steps: [{ name: 'unit', wave: 1 }],
      progressRoot,
      visibility: 'group',
    });
    await withNullCwd.finish('passed');

    /* 2. Legacy run-progress/v1 JSON without cwd parses cleanly via schema and readNodeRunProgress. */
    const legacyId = randomUUID();
    const legacyNow = new Date().toISOString();
    const legacyRecord = {
      id: legacyId,
      parentId: null,
      admissionId: null,
      namedRunId: null,
      scope: null,
      project: 'legacy-project',
      label: 'legacy-gate',
      kind: 'gate',
      pid: process.pid,
      planDigest: 'b'.repeat(64),
      status: 'passed',
      startedAt: legacyNow,
      updatedAt: legacyNow,
      finishedAt: legacyNow,
      durationMs: 100,
      totalSteps: 1,
      totalWaves: 1,
      completedSteps: 1,
      currentStep: null,
      failedStep: null,
      steps: [
        {
          name: 'unit',
          number: 1,
          wave: 1,
          status: 'passed',
          startedAt: legacyNow,
          finishedAt: legacyNow,
          durationMs: 100,
        },
      ],
      previousSuccess: null,
    };
    expect(NodeRunProgressSchema.parse(legacyRecord).cwd).toBeUndefined();
    await writeFile(
      path.join(progressRoot, `${legacyId}.json`),
      JSON.stringify({
        schema: RUN_PROGRESS_SCHEMA,
        process: await identity(process.pid),
        progress: legacyRecord,
      }),
    );

    const snapshot = await readNodeRunProgress({ profileFile });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status !== 'ok') return;
    expect(snapshot.runs.find((run) => run.id === withCwd.id)?.cwd).toBe(explicitDir);
    expect(snapshot.runs.find((run) => run.id === withNullCwd.id)?.cwd).toBeNull();
    expect(snapshot.runs.find((run) => run.id === legacyId)?.cwd).toBeUndefined();

    /* 3. devkit quality check with a passport declaring only identity.repositoryId records repositoryId + cwd. */
    const repoOnlyRoot = await createQualityProjectFixture('repo-without-project');
    await writeFile(
      path.join(repoOnlyRoot, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/repo-without-project',
          policy: 'public-source',
        },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
        },
      }),
    );
    const code = await runSemanticCli(['check'], {
      cwd: repoOnlyRoot,
      packageRoot: QUALITY_PACKAGE_ROOT,
      environment: {
        [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
          root: progressRoot,
          runId: null,
          parentId: null,
          admissionId: null,
          namedRunId: null,
          label: null,
          project: null,
          scope: null,
          visibility: 'group',
        }),
      },
      out: () => {},
      err: () => {},
    });
    expect(code).toBe(0);
    const afterQuality = await readNodeRunProgress({ profileFile });
    expect(afterQuality.status).toBe('ok');
    if (afterQuality.status !== 'ok') return;
    const qualityRun = afterQuality.runs.find((run) => run.label === 'quality-check');
    expect(qualityRun).toMatchObject({
      kind: 'quality',
      project: 'example/repo-without-project',
      cwd: repoOnlyRoot,
      status: 'passed',
    });
  });
});
