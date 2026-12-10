import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type NodeRunProgress,
  openRunProgress,
  readNodeQueue,
  readNodeRunProgress,
  resolveRunProgressRoot,
  selectActiveChildStep,
  summarizeRunProgress,
} from 'stitchdevkit/release/run-observation';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../src/node/run-policy.ts';
import { readRunStepPlan, runStepPlanInNodePlace } from '../src/node/run-step-plan.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue, runQueueFile } from '../src/run/admission-queue.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

const tempRoot = temporaryRoots();

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

function sampleProgress(overrides: Partial<NodeRunProgress> = {}): NodeRunProgress {
  return {
    id: '550e8400-e29b-41d4-a716-446655440000',
    parentId: null,
    admissionId: null,
    namedRunId: null,
    scope: null,
    project: 'sample-app',
    label: 'sample-acceptance',
    kind: 'acceptance',
    pid: process.pid,
    planDigest: 'a'.repeat(64),
    status: 'running',
    startedAt: '2026-11-28T03:00:00.000Z',
    updatedAt: '2026-11-28T03:00:50.000Z',
    finishedAt: null,
    durationMs: null,
    totalSteps: 2,
    totalWaves: 2,
    completedSteps: 1,
    currentStep: {
      name: 'e2e',
      number: 2,
      of: 2,
      wave: 2,
      startedAt: '2026-11-28T03:00:20.000Z',
    },
    failedStep: null,
    steps: [
      {
        name: 'build',
        number: 1,
        wave: 1,
        status: 'passed',
        startedAt: '2026-11-28T03:00:00.000Z',
        finishedAt: '2026-11-28T03:00:20.000Z',
        durationMs: 20_000,
      },
      {
        name: 'e2e',
        number: 2,
        wave: 2,
        status: 'running',
        startedAt: '2026-11-28T03:00:20.000Z',
        finishedAt: null,
        durationMs: null,
      },
    ],
    previousSuccess: {
      completedAt: '2026-11-28T02:00:00.000Z',
      totalDurationMs: 100_000,
      steps: [
        { name: 'build', wave: 1, durationMs: 20_000 },
        { name: 'e2e', wave: 2, durationMs: 80_000 },
      ],
    },
    ...overrides,
  };
}

describe('typed run kinds, declarative step plans and progress summaries', () => {
  test('summarizeRunProgress weighs progress by previousSuccess, caps running steps below 100% and falls back cleanly without history', () => {
    const withHistory = summarizeRunProgress(
      sampleProgress(),
      new Date('2026-11-28T03:01:00.000Z'),
    );
    /* build (20s done) + e2e (40s of 80s) = 60s / 100s = 60%, 40s left. */
    expect(withHistory).toEqual({
      percent: 60,
      basis: 'history',
      estimatedRemainingMs: 40_000,
      elapsedMs: 60_000,
      completedSteps: 1,
      totalSteps: 2,
      activeStepName: 'e2e',
      activeChildStep: null,
    });

    /* Overrunning active step caps at 95% of its weight and <= 99% overall. */
    const overrun = summarizeRunProgress(
      sampleProgress(),
      new Date('2026-11-28T03:10:00.000Z'),
    );
    expect(overrun.percent).toBe(96);
    expect(overrun.estimatedRemainingMs).toBe(4_000);

    /* Without history: step-based percentage and null ETA. */
    const withoutHistory = summarizeRunProgress(
      sampleProgress({ previousSuccess: null }),
      new Date('2026-11-28T03:01:00.000Z'),
    );
    expect(withoutHistory).toEqual({
      percent: 50,
      basis: 'steps',
      estimatedRemainingMs: null,
      elapsedMs: 60_000,
      completedSteps: 1,
      totalSteps: 2,
      activeStepName: 'e2e',
      activeChildStep: null,
    });

    /* Passed run reaches 100% with 0 ms remaining. */
    const passed = summarizeRunProgress(
      sampleProgress({
        status: 'passed',
        finishedAt: '2026-11-28T03:01:30.000Z',
        completedSteps: 2,
        currentStep: null,
      }),
    );
    expect(passed.percent).toBe(100);
    expect(passed.estimatedRemainingMs).toBe(0);
    expect(passed.activeStepName).toBeNull();
    expect(passed.activeChildStep).toBeNull();
  });

  test('summarizeRunProgress computes wall-clock wave maxima for parallel waves while preserving sequential plans', () => {
    /*
     * Parallel wave plan modeled after a multi-wave gate run:
     *   wave 1: install (10s)
     *   wave 2: 3 parallel steps (5s, 20s, 15s) -> wave wall-clock = 20s (sum would be 40s)
     *   wave 3: test (300s)
     *   wave 4: 3 parallel lanes (17s, 122s, 122s) -> wave wall-clock = 122s (sum would be 261s)
     * Total wall-clock history weight = 10 + 20 + 300 + 122 = 452s (not 611s).
     */
    const parallelRun = (overrides: Partial<NodeRunProgress> = {}): NodeRunProgress =>
      sampleProgress({
        totalSteps: 8,
        totalWaves: 4,
        completedSteps: 4,
        startedAt: '2026-11-28T03:00:00.000Z',
        updatedAt: '2026-11-28T03:00:54.000Z',
        currentStep: {
          name: 'test',
          number: 5,
          of: 8,
          wave: 3,
          startedAt: '2026-11-28T03:00:30.000Z',
        },
        steps: [
          {
            name: 'install',
            number: 1,
            wave: 1,
            status: 'passed',
            startedAt: '2026-11-28T03:00:00.000Z',
            finishedAt: '2026-11-28T03:00:10.000Z',
            durationMs: 10_000,
          },
          {
            name: 'lint',
            number: 2,
            wave: 2,
            status: 'passed',
            startedAt: '2026-11-28T03:00:10.000Z',
            finishedAt: '2026-11-28T03:00:15.000Z',
            durationMs: 5_000,
          },
          {
            name: 'check',
            number: 3,
            wave: 2,
            status: 'passed',
            startedAt: '2026-11-28T03:00:10.000Z',
            finishedAt: '2026-11-28T03:00:30.000Z',
            durationMs: 20_000,
          },
          {
            name: 'docs',
            number: 4,
            wave: 2,
            status: 'passed',
            startedAt: '2026-11-28T03:00:10.000Z',
            finishedAt: '2026-11-28T03:00:25.000Z',
            durationMs: 15_000,
          },
          {
            name: 'test',
            number: 5,
            wave: 3,
            status: 'running',
            startedAt: '2026-11-28T03:00:30.000Z',
            finishedAt: null,
            durationMs: null,
          },
          {
            name: 'test:conformance',
            number: 6,
            wave: 4,
            status: 'pending',
            startedAt: null,
            finishedAt: null,
            durationMs: null,
          },
          {
            name: 'test:runtime-generations',
            number: 7,
            wave: 4,
            status: 'pending',
            startedAt: null,
            finishedAt: null,
            durationMs: null,
          },
          {
            name: 'test:native',
            number: 8,
            wave: 4,
            status: 'pending',
            startedAt: null,
            finishedAt: null,
            durationMs: null,
          },
        ],
        previousSuccess: {
          completedAt: '2026-11-28T02:00:00.000Z',
          totalDurationMs: 452_000,
          steps: [
            { name: 'install', wave: 1, durationMs: 10_000 },
            { name: 'lint', wave: 2, durationMs: 5_000 },
            { name: 'check', wave: 2, durationMs: 20_000 },
            { name: 'docs', wave: 2, durationMs: 15_000 },
            { name: 'test', wave: 3, durationMs: 300_000 },
            { name: 'test:conformance', wave: 4, durationMs: 17_000 },
            { name: 'test:runtime-generations', wave: 4, durationMs: 122_000 },
            { name: 'test:native', wave: 4, durationMs: 122_000 },
          ],
        },
        ...overrides,
      });

    /* At t = 54s (24s into wave 3): wave 1 (10s) + wave 2 (20s) + 24s earned = 54s / 452s -> 398s left. */
    const duringWave3 = summarizeRunProgress(
      parallelRun(),
      new Date('2026-11-28T03:00:54.000Z'),
    );
    expect(duringWave3.basis).toBe('history');
    expect(duringWave3.estimatedRemainingMs).toBe(398_000);
    expect(duringWave3.percent).toBe(12);

    /* Inside parallel wave 4: fast step finished, two 122s lanes running for 22s -> 100s remaining. */
    const duringWave4 = summarizeRunProgress(
      parallelRun({
        completedSteps: 6,
        currentStep: {
          name: 'test:runtime-generations',
          number: 7,
          of: 8,
          wave: 4,
          startedAt: '2026-11-28T03:05:30.000Z',
        },
        steps: parallelRun().steps.map((step): NodeRunProgress['steps'][number] => {
          if (step.wave <= 3) {
            return {
              ...step,
              status: 'passed',
              finishedAt: '2026-11-28T03:05:30.000Z',
              durationMs: step.durationMs ?? 300_000,
            };
          }
          if (step.name === 'test:conformance') {
            return {
              ...step,
              status: 'passed',
              startedAt: '2026-11-28T03:05:30.000Z',
              finishedAt: '2026-11-28T03:05:47.000Z',
              durationMs: 17_000,
            };
          }
          return {
            ...step,
            status: 'running',
            startedAt: '2026-11-28T03:05:30.000Z',
          };
        }),
      }),
      new Date('2026-11-28T03:05:52.000Z'),
    );
    expect(duringWave4.estimatedRemainingMs).toBe(100_000);
    expect(duringWave4.percent).toBe(Math.round(((452_000 - 100_000) / 452_000) * 100));

    /* Overrunning parallel wave caps each running step at 95% -> 5% of 122s = 6100ms remaining. */
    const overrunWave4 = summarizeRunProgress(
      parallelRun({
        completedSteps: 6,
        steps: parallelRun().steps.map((step): NodeRunProgress['steps'][number] =>
          step.wave <= 3 || step.name === 'test:conformance'
            ? {
                ...step,
                status: 'passed',
                finishedAt: '2026-11-28T03:05:47.000Z',
                durationMs: step.durationMs ?? 17_000,
              }
            : {
                ...step,
                status: 'running',
                startedAt: '2026-11-28T03:05:30.000Z',
              },
        ),
      }),
      new Date('2026-11-28T03:15:30.000Z'),
    );
    expect(overrunWave4.estimatedRemainingMs).toBe(6_100);
    expect(overrunWave4.percent).toBe(99);
  });

  test('parentId nesting contract keeps a running parent authoritative over finished children and surfaces active child steps', () => {
    const admissionId = '11111111-1111-4111-8111-111111111111';
    const parentId = '22222222-2222-4222-8222-222222222222';
    const finishedChildId = '33333333-3333-4333-8333-333333333333';
    const runningChildId = '44444444-4444-4444-8444-444444444444';
    const runningGrandchildId = '55555555-5555-4555-8555-555555555555';

    const parent = sampleProgress({
      id: parentId,
      parentId: null,
      admissionId,
      label: 'project-gate',
      kind: 'gate',
      status: 'running',
    });
    const finishedChild = sampleProgress({
      id: finishedChildId,
      parentId,
      admissionId,
      label: 'release-deploy',
      kind: 'release',
      status: 'passed',
      startedAt: '2026-11-28T03:00:25.000Z',
      updatedAt: '2026-11-28T03:00:26.000Z',
      finishedAt: '2026-11-28T03:00:26.000Z',
      durationMs: 1_000,
      completedSteps: 2,
      currentStep: null,
      previousSuccess: null,
    });

    /* Running parent + finished child: root stays the parent, activeChildStep stays null. */
    const withFinishedChild = [finishedChild, parent];
    expect(resolveRunProgressRoot(withFinishedChild, { admissionId })?.id).toBe(parentId);
    const summaryWithFinished = summarizeRunProgress(
      parent,
      new Date('2026-11-28T03:01:00.000Z'),
      withFinishedChild,
    );
    expect(summaryWithFinished.percent).toBe(60);
    expect(summaryWithFinished.activeStepName).toBe('e2e');
    expect(summaryWithFinished.activeChildStep).toBeNull();

    /* Running parent + active child: parent metrics stay intact and activeChildStep names the child step. */
    const runningChild = sampleProgress({
      id: runningChildId,
      parentId,
      admissionId,
      label: 'quality-check',
      kind: 'quality',
      status: 'running',
      startedAt: '2026-11-28T03:00:30.000Z',
      updatedAt: '2026-11-28T03:00:40.000Z',
      totalSteps: 3,
      totalWaves: 3,
      completedSteps: 1,
      currentStep: {
        name: 'semantic scan',
        number: 2,
        of: 3,
        wave: 2,
        startedAt: '2026-11-28T03:00:35.000Z',
      },
      previousSuccess: null,
    });
    const summaryWithActiveChild = summarizeRunProgress(
      parent,
      new Date('2026-11-28T03:01:00.000Z'),
      [finishedChild, runningChild, parent],
    );
    expect(summaryWithActiveChild.percent).toBe(60);
    expect(summaryWithActiveChild.activeStepName).toBe('e2e');
    expect(summaryWithActiveChild.activeChildStep).toEqual({
      runId: runningChildId,
      label: 'quality-check',
      kind: 'quality',
      stepName: 'semantic scan',
      number: 2,
      of: 3,
      wave: 2,
      startedAt: '2026-11-28T03:00:35.000Z',
    });

    /* Deepest running descendant wins when nested three levels deep. */
    const runningGrandchild = sampleProgress({
      id: runningGrandchildId,
      parentId: runningChildId,
      admissionId,
      label: 'tsc-check',
      kind: 'quality',
      status: 'running',
      startedAt: '2026-11-28T03:00:36.000Z',
      updatedAt: '2026-11-28T03:00:40.000Z',
      totalSteps: 1,
      totalWaves: 1,
      completedSteps: 0,
      currentStep: {
        name: 'typecheck',
        number: 1,
        of: 1,
        wave: 1,
        startedAt: '2026-11-28T03:00:36.000Z',
      },
      previousSuccess: null,
    });
    expect(
      selectActiveChildStep(parent, [parent, runningChild, runningGrandchild])?.runId,
    ).toBe(runningGrandchildId);

    /* Terminal parent never surfaces an active child step. */
    const finishedParent = sampleProgress({
      ...parent,
      status: 'passed',
      finishedAt: '2026-11-28T03:02:00.000Z',
      completedSteps: 2,
      currentStep: null,
    });
    expect(
      selectActiveChildStep(finishedParent, [finishedParent, runningChild]),
    ).toBeNull();
  });

  test('parseRunArguments accepts --kind and --plan, and refuses invalid kinds or mixing --plan with --', () => {
    expect(
      parseRunArguments([
        '--label',
        'app-accept',
        '--kind',
        'acceptance',
        '--plan',
        '/tmp/plan.json',
      ]),
    ).toEqual({
      label: 'app-accept',
      kind: 'acceptance',
      planPath: '/tmp/plan.json',
    });
    expect(
      parseRunArguments([
        '--label',
        'app-build',
        '--kind',
        'build',
        '--',
        'bun',
        'build',
      ]),
    ).toEqual({
      label: 'app-build',
      kind: 'build',
      argv: ['bun', 'build'],
    });
    expect(() =>
      parseRunArguments(['--label', 'app-bad', '--kind', 'unknown', '--', 'bun', 'test']),
    ).toThrow('--kind is one of');
    expect(() =>
      parseRunArguments([
        '--label',
        'app-both',
        '--kind',
        'test',
        '--plan',
        '/tmp/plan.json',
        '--',
        'bun',
        'test',
      ]),
    ).toThrow('mutually exclusive');
  });

  test('admitRun and enterRunQueue persist kind in sidecars (leaving 0.290.1 files clean) and expose kind in readNodeQueue', async () => {
    const stateRoot = await tempRoot('run-kind-queue-');
    const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
    await writeFile(
      path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: {
          budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
          concurrentRuns: 1,
        },
      }),
    );
    const alive = new Set([process.pid, 9_401]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };

    const held = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'app-acceptance',
      kind: 'acceptance',
      place: {
        project: 'sample-app',
        unit: 'devkit-run-0123456789ab.scope',
        manager: 'system',
      },
      ...probe,
    });
    if (held.status !== 'admitted') throw new Error('expected admission');
    const queued = await enterRunQueue({
      stateRoot,
      label: 'app-build',
      kind: 'build',
      waitSeconds: 600,
      pid: 9_401,
      project: 'sample-app',
      ...probe,
    });

    const rawAdmissions = JSON.parse(
      await readFile(runAdmissionsFile(stateRoot), 'utf8'),
    );
    const rawQueue = JSON.parse(await readFile(runQueueFile(stateRoot), 'utf8'));
    expect('kind' in rawAdmissions.admissions[0]).toBe(false);
    expect('kind' in rawQueue.waiters[0]).toBe(false);

    const snapshot = await readNodeQueue({ profileFile, ...probe });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.holders[0]?.kind).toBe('acceptance');
      expect(snapshot.waiters[0]?.kind).toBe('build');
    }

    await queued.leave();
    await held.release();
  });

  test('runStepPlanInNodePlace publishes step-by-step run-progress/v1, stops on first failure and records failedStep', async () => {
    const root = await tempRoot('run-step-plan-');
    const progressRoot = path.join(root, 'run-progress');
    const planFile = path.join(root, 'plan.json');
    await writeFile(
      planFile,
      JSON.stringify({
        schema: 'run-step-plan/v1',
        steps: [
          { name: 'verify', argv: ['bun', 'run', 'devkit:verify'] },
          { name: 'build', argv: ['bun', 'run', 'build'] },
          { name: 'acceptance', argv: ['bun', 'run', 'acceptance:local'] },
        ],
      }),
    );
    const plan = await readRunStepPlan(planFile);

    const ran: string[] = [];
    const failedOutcome = await runStepPlanInNodePlace({
      plan,
      label: 'sample-acceptance',
      kind: 'acceptance',
      projectId: 'sample-app',
      runtimeMaxSeconds: 600,
      progressRoot,
      report: () => {},
      deps: {
        held: () => ({
          unit: 'devkit-run-0123456789ab.scope',
          manager: 'system',
          scratchBytes: null,
          cpuPercent: 100,
        }),
        execute: async (argv) => {
          ran.push(argv.join(' '));
          return argv.includes('build') ? 2 : 0;
        },
      },
    });
    expect(failedOutcome).toEqual({ status: 'ran', exitCode: 2 });
    expect(ran).toEqual(['bun run devkit:verify', 'bun run build']);

    const afterFail = await readNodeRunProgress({ progressRoot });
    expect(afterFail.status).toBe('ok');
    if (afterFail.status === 'ok') {
      expect(afterFail.runs).toHaveLength(1);
      expect(afterFail.runs[0]?.kind).toBe('acceptance');
      expect(afterFail.runs[0]?.status).toBe('failed');
      expect(afterFail.runs[0]?.failedStep).toBe('build');
      expect(afterFail.runs[0]?.steps.map((s) => [s.name, s.status])).toEqual([
        ['verify', 'passed'],
        ['build', 'failed'],
        ['acceptance', 'pending'],
      ]);
    }

    /* Direct public openRunProgress works identically for project scripts. */
    const direct = await openRunProgress({
      environment: {},
      kind: 'test',
      label: 'direct-test',
      project: 'sample-app',
      steps: [{ name: 'unit', wave: 1 }],
      progressRoot,
    });
    await direct.startStep('unit');
    await direct.finishStep('unit', 'passed');
    await direct.finish('passed');
    expect(direct.id).not.toBeNull();
  });
});
