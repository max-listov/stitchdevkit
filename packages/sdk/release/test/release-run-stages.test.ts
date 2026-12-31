import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { git } from '../../../../test/fixtures/git.ts';
import { buildExecution } from '../src/build/build-resource-context.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { clearActiveReleaseControl } from '../src/engine/control.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { ReleaseCommandSchema } from '../src/engine/release-command-name.ts';
import { writeAttempt } from '../src/engine/run/attempt-record.ts';
import {
  REHEARSED_BOUNDARY_DRIFT_MESSAGE,
  RETAINED_BOUNDARY_DRIFT_MESSAGE,
  runtimeBoundaryDrifted,
} from '../src/engine/run/candidate-stages.ts';
import { openReleaseRun, type ReleaseRunContext } from '../src/engine/run/context.ts';
import { classifyFailure } from '../src/engine/run/failure-classification.ts';
import { abandonedReleaseSha } from '../src/engine/run/finalize.ts';
import { accountedPrepareOperations } from '../src/engine/run/prepare-operations.ts';
import { ROUTES } from '../src/engine/run/routes.ts';
import { finishStageLog, runStage } from '../src/engine/run/stage-runner.ts';
import type { ReleaseStage, ReleaseStageTiming } from '../src/engine/schema-core.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** A release run opened on a real fixture, with the records it owns released again when the test ends. */
async function openedRun(
  command: ReleaseOptions['command'] = 'prewarm',
): Promise<ReleaseRunContext> {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  return openReleaseRun(ReleaseOptionsSchema.parse({ ...fixture.options, command }));
}

async function releaseRecords(context: ReleaseRunContext): Promise<void> {
  await finishStageLog(context);
  await clearActiveReleaseControl(context.layout, context.activeControl);
}

test('artifact delivery does not acquire producer admission, while source and database gates do', async () => {
  const run = await openedRun();
  const artifactRun = {
    ...run,
    plannedStages: [
      'prepare',
      'build',
      'database-gates',
      'prepare',
    ] satisfies ReleaseStage[],
    options: ReleaseOptionsSchema.parse({
      ...run.options,
      releaseArtifact: run.layout.releaseRoot,
    }),
  };
  try {
    for (const stage of ['prepare', 'build'] satisfies ReleaseStage[]) {
      await runStage(artifactRun, stage, stage, async () => {
        expect(buildExecution.getStore()).toBeUndefined();
      });
    }
    await runStage(artifactRun, 'database-gates', 'database-gates', async () => {
      expect(buildExecution.getStore()).toBeDefined();
    });
    await runStage(
      { ...artifactRun, options: run.options },
      'prepare',
      'prepare',
      async () => {
        expect(buildExecution.getStore()).toBeDefined();
      },
    );
  } finally {
    await releaseRecords(artifactRun);
  }
});

describe('every command that runs release stages has a route', () => {
  test('the route table names exactly the commands of the options, minus verify', () => {
    expect(Object.keys(ROUTES).sort()).toEqual(
      ReleaseCommandSchema.options.filter((command) => command !== 'verify').sort(),
    );
  });
});

describe('a candidate sealed before the boundary moved is not activated', () => {
  const boundary = {
    migrationFingerprint: 'abc',
    databaseTransition: { strategy: 'online', pending: ['001'] },
    requirements: [{ id: 'disk', minimumBytes: 10 }],
  };

  test('the same boundary, built in another key order, has not drifted', () => {
    expect(
      runtimeBoundaryDrifted(
        {
          requirements: [{ minimumBytes: 10, id: 'disk' }],
          databaseTransition: { pending: ['001'], strategy: 'online' },
          migrationFingerprint: 'abc',
        },
        boundary,
      ),
    ).toBe(false);
  });

  test('a sealed receipt that never recorded a transition equals a fresh null one', () => {
    const fresh = { ...boundary, databaseTransition: null };
    const { databaseTransition: _omitted, ...sealed } = boundary;
    expect(runtimeBoundaryDrifted(fresh, sealed)).toBe(false);
  });

  const drifts: [string, Parameters<typeof runtimeBoundaryDrifted>[0]][] = [
    ['the migration fingerprint', { ...boundary, migrationFingerprint: 'abd' }],
    ['the migration fingerprint going away', { ...boundary, migrationFingerprint: null }],
    [
      'the database transition',
      { ...boundary, databaseTransition: { strategy: 'maintenance', pending: ['001'] } },
    ],
    ['the database transition going away', { ...boundary, databaseTransition: null }],
    [
      'the host requirements',
      { ...boundary, requirements: [{ id: 'disk', minimumBytes: 11 }] },
    ],
    ['a requirement going away', { ...boundary, requirements: [] }],
  ];
  for (const [name, fresh] of drifts)
    test(`${name} is drift`, () => {
      expect(runtimeBoundaryDrifted(fresh, boundary)).toBe(true);
    });

  test('the two refusals say what the operator can do next', () => {
    expect(REHEARSED_BOUNDARY_DRIFT_MESSAGE).toContain('rehearse again');
    expect(RETAINED_BOUNDARY_DRIFT_MESSAGE).toContain('--force-full');
    expect(RETAINED_BOUNDARY_DRIFT_MESSAGE).toContain('discard-candidate');
  });
});

describe('the prepare breakdown carries the part it cannot explain', () => {
  const stage = (durationMs: number, unaccountedMs = 0): ReleaseStageTiming => ({
    id: 'prepare',
    startedAt: '2026-10-06T00:00:00.000Z',
    finishedAt: '2026-10-06T00:00:01.000Z',
    durationMs,
    operations: [],
    commandWaitMs: 0,
    unaccountedMs,
  });
  test('the remainder is the time nothing named ran, not the stage less its operations', () => {
    expect(
      accountedPrepareOperations({
        prepareOperations: [
          { id: 'install', durationMs: 300 },
          { id: 'gates', durationMs: 200 },
        ],
        stageTimings: [stage(1_000, 40), stage(2_000, 60)],
      }),
    ).toEqual([
      { id: 'install', durationMs: 300 },
      { id: 'gates', durationMs: 200 },
      { id: 'unaccounted', durationMs: 100 },
    ]);
  });

  test('a stage whose every moment is named leaves no remainder', () => {
    expect(
      accountedPrepareOperations({
        prepareOperations: [{ id: 'install', durationMs: 1_000 }],
        stageTimings: [stage(1_000)],
      }),
    ).toEqual([{ id: 'install', durationMs: 1_000 }]);
  });

  test('a run without a prepare stage reports only what was measured', () => {
    expect(
      accountedPrepareOperations({
        prepareOperations: [{ id: 'install', durationMs: 5 }],
        stageTimings: [],
      }),
    ).toEqual([{ id: 'install', durationMs: 5 }]);
  });
});

describe('the attempt record says everything the run knows at each transition', () => {
  test('a running attempt names the command, the planned stages and the stage in progress', async () => {
    const run = await openedRun();
    await writeAttempt(run, 'running');
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(run.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt).toMatchObject({
      attemptId: run.attemptId,
      command: 'prewarm',
      sha: run.options.sha,
      status: 'running',
      stage: 'sync',
      plannedStages: ['sync', 'prepare'],
      failureCount: 0,
      failureKind: null,
      finishedAt: null,
      previousSha: null,
      recovery: 'not-needed',
    });
    await releaseRecords(run);
  });

  test('a failed attempt counts the failures and names the stage that failed over the stage in progress', async () => {
    const run = await openedRun();
    run.progress.activeStage = 'prepare';
    await classifyFailure(run, new Error('install broke'));
    await writeAttempt(run, 'failed', new Error('install broke'));
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(run.layout.attemptReportPath, 'utf8')),
    );
    expect(attempt).toMatchObject({
      status: 'failed',
      stage: 'prepare',
      failureCount: 1,
    });
    expect(attempt.failureDetail).toContain('install broke');
    expect(attempt.finishedAt).not.toBeNull();
    await releaseRecords(run);
  });

  test('the same state written twice leaves one latest report and one archive per attempt', async () => {
    const run = await openedRun();
    await writeAttempt(run, 'running');
    await writeAttempt(run, 'running');
    const archive = `${run.options.sha}-${run.attemptId}.json`;
    expect(await Bun.file(`${run.layout.attemptsRoot}/${archive}`).exists()).toBe(true);
    await releaseRecords(run);
  });
});

describe('a failed stage is classified by where it failed', () => {
  const databaseStages: ReleaseStage[] = ['migrate', 'seed'];

  /** The run as if `stage` was in progress, under `command`; a copy, so the shared records stay the run's. */
  async function failingAt(
    stage: ReleaseRunContext['progress']['activeStage'],
    command: ReleaseOptions['command'] = 'prewarm',
  ) {
    const run = await openedRun();
    run.progress.activeStage = stage;
    const failing: ReleaseRunContext = {
      ...run,
      options: { ...run.options, command },
    };
    await classifyFailure(failing, new Error(`${stage} failed`));
    await releaseRecords(run);
    return failing;
  }

  test('the failure is the first entry and the stage is the one in progress', async () => {
    const run = await failingAt('prepare');
    expect(run.failedStage).toBe('prepare');
    expect(
      run.failures.map((error) => (error instanceof Error ? error.message : error)),
    ).toEqual(['prepare failed']);
    expect(run.recovery).toBe('not-needed');
    expect(run.databaseChanged).toBe(false);
    expect(run.databaseEvidence.mutationPossible).toBe(false);
  });

  for (const stage of databaseStages)
    test(`a failure in ${stage} marks the database as possibly changed`, async () => {
      const run = await failingAt(stage);
      expect(run.databaseEvidence.mutationPossible).toBe(true);
      expect(run.databaseChanged).toBe(true);
      expect(run.recovery).toBe('not-needed');
    });

  test('a failure in content asks for a manual recovery and names the step', async () => {
    const run = await failingAt('content');
    expect(run.recovery).toBe('manual-required');
    expect(run.recoverySteps).toHaveLength(1);
    expect(run.recoverySteps[0]).toContain('Content mutation may be partially applied');
    expect(run.recoveryReasons).toEqual(['content-partially-applied']);
    expect(run.databaseChanged).toBe(true);
  });

  test('a content mutation that was applied asks for it even when a later stage failed', async () => {
    const opened = await openedRun();
    opened.progress.activeStage = 'activate';
    const failing: ReleaseRunContext = { ...opened, contentMutationApplied: true };
    await classifyFailure(failing, new Error('activate failed'));
    await releaseRecords(opened);
    expect(failing.recovery).toBe('manual-required');
    expect(failing.failedStage).toBe('activate');
  });

  test('an activation failure while another release serves is not rolled back', async () => {
    const run = await failingAt('activate', 'rollback');
    expect(run.recovery).toBe('not-needed');
    expect(run.recoverySteps).toEqual([]);
    expect(run.recoveryReasons).toEqual([]);
  });

  test('a step already named is not named twice', async () => {
    const opened = await openedRun();
    opened.progress.activeStage = 'content';
    const failing: ReleaseRunContext = { ...opened, contentMutationApplied: true };
    await classifyFailure(failing, new Error('first'));
    await classifyFailure(failing, new Error('second'));
    await releaseRecords(opened);
    expect(failing.recoverySteps).toHaveLength(1);
    expect(failing.recoveryReasons).toEqual(['content-partially-applied']);
    expect(failing.failures).toHaveLength(2);
  });
});

describe('only a release that served and was rolled away from is abandoned', () => {
  /** A serving release with a prepared candidate on top of it. */
  async function candidateOnTopOfServing() {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const initial = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(initial);
    await Bun.write(`${fixture.publisherRoot}/candidate.txt`, 'candidate\n');
    for (const args of [
      ['add', 'candidate.txt'],
      ['commit', '-m', 'candidate release'],
      ['push', 'origin', 'main'],
    ])
      await runStageCommand({
        command: 'git',
        args,
        cwd: fixture.publisherRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const candidate = ReleaseOptionsSchema.parse({
      ...initial,
      command: 'rehearse',
      sha,
    });
    await runRelease(candidate);
    return { initial, candidate, layout: createReleaseLayout(candidate) };
  }

  test('a prepared candidate nothing activated is kept for the next attempt', async () => {
    const { candidate, layout } = await candidateOnTopOfServing();
    expect(await abandonedReleaseSha(candidate, layout)).toBeUndefined();
  }, 120_000);

  test('a candidate that activated and is no longer serving is abandoned', async () => {
    const { candidate, layout } = await candidateOnTopOfServing();
    await writeReleaseMetadata(layout, {
      ...(await readReleaseMetadata(layout)),
      activatedAt: new Date().toISOString(),
    });
    expect(await abandonedReleaseSha(candidate, layout)).toBe(candidate.sha);
    expect(
      await abandonedReleaseSha({ ...candidate, command: 'rollback' }, layout),
    ).toBeUndefined();
  }, 120_000);

  test('the release that is serving is never abandoned', async () => {
    const { initial } = await candidateOnTopOfServing();
    expect(
      await abandonedReleaseSha(initial, createReleaseLayout(initial)),
    ).toBeUndefined();
  }, 120_000);

  test('a release whose metadata cannot be read names nothing', async () => {
    const run = await openedRun();
    expect(await abandonedReleaseSha(run.options, run.layout)).toBeUndefined();
    await releaseRecords(run);
  });
});
