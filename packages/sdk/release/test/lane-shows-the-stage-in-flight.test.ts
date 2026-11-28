import { describe, expect, test } from 'bun:test';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import { RELEASE_LOG_RETENTION_DAYS } from '../src/release/log-artifact-contract.ts';

const observation = {
  schemaVersion: 1,
  projectId: 'sample-project',
  deploymentId: 'primary',
  environment: 'production',
};

/** An attempt exactly as the engine writes one at the start of a stage. */
function attemptAt(input: {
  stage: string;
  transitionAt: string | null;
  transitionOrdinal: number | null;
  finishedStages: number;
}) {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    attemptId: '10000000-0000-4000-8000-000000000001',
    invocationId: '20000000-0000-4000-8000-000000000001',
    observation,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: 'running',
    stage: input.stage,
    startedAt: '2026-08-26T18:23:19.000Z',
    finishedAt: null,
    ...(input.transitionAt === null ? {} : { transitionAt: input.transitionAt }),
    ...(input.transitionOrdinal === null
      ? {}
      : { transitionOrdinal: input.transitionOrdinal }),
    failureCount: 0,
    failureKind: null,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    cleanup: null,
    freshVerification: null,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    plannedStages: ['sync', 'prepare', 'preflight', 'candidate', 'activate', 'verify'],
    stages: Array.from({ length: input.finishedStages }, (_, index) => ({
      id: ['sync', 'prepare', 'preflight'][index] ?? 'verify',
      startedAt: '2026-08-26T18:23:19.000Z',
      finishedAt: '2026-08-26T18:23:20.000Z',
      durationMs: 1_000,
    })),
    /*
     * The first stage's log, as the run records it once that stage ends. It is
     * here because it is what used to name the transition: at the start of the
     * second stage the derived ordinal matched this artifact, and the lane
     * reported its stage instead of the one in flight.
     */
    logArtifacts: [
      {
        status: 'available',
        reference: {
          schemaVersion: 1,
          invocationId: '20000000-0000-4000-8000-000000000001',
          attemptId: '10000000-0000-4000-8000-000000000001',
          sha: 'a'.repeat(40),
          stage: 'sync',
          transitionOrdinal: 1,
          artifactId: `release-log-${'b'.repeat(64)}`,
          sha256: 'c'.repeat(64),
          byteOffset: 0,
          byteLength: 128,
          lineCount: 4,
          sourceBytes: 128,
          truncated: false,
          capturedAt: '2026-08-26T18:23:20.000Z',
          retentionDays: RELEASE_LOG_RETENTION_DAYS,
        },
      },
    ],
  });
}

/**
 * The lane is what a person looks at while a release is running.
 *
 * The transition was projected from the number of *finished* stages, which is
 * one less than the stage now running, so the artifact lookup matched the log of
 * the stage that had just ended and its name replaced the name of the stage
 * actually in flight. Measured on a four-minute run: two events, both naming the
 * first stage, while the longest stage — five to seven minutes of gates — was
 * structurally invisible and progress arrived in a jump at the end. The question
 * a reader has at that moment is "where is it now and has it hung", and it had
 * no answer anywhere in the lane.
 */
describe('the lane names the stage that is running', () => {
  test('a stage that has just started is the stage the lane reports', () => {
    const event = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'prepare',
        transitionAt: '2026-08-26T18:23:25.000Z',
        transitionOrdinal: 2,
        finishedStages: 1,
      }),
    );

    expect(event?.payload.productionStage).toBe('prepare');
    expect(event?.payload.transitionOrdinal).toBe(2);
  });

  /* One stage, one transition: the first stage used to occupy two. */
  test('two consecutive stages produce two different names', () => {
    const sync = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'sync',
        transitionAt: '2026-08-26T18:23:19.000Z',
        transitionOrdinal: 1,
        finishedStages: 0,
      }),
    );
    const prepare = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'prepare',
        transitionAt: '2026-08-26T18:23:25.000Z',
        transitionOrdinal: 2,
        finishedStages: 1,
      }),
    );

    expect([sync?.payload.productionStage, prepare?.payload.productionStage]).toEqual([
      'sync',
      'prepare',
    ]);
    expect(sync?.eventId).not.toBe(prepare?.eventId);
  });

  /**
   * Every attempt written while a run is in flight has `finishedAt: null`, so
   * the timestamp fell through to the run's start: a nine-minute run stamped all
   * eight of its transitions with the same moment, and a lane with sequence and
   * cursors was useless for chronology.
   */
  test('the timestamp is the transition, not the start of the run', () => {
    const event = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'prepare',
        transitionAt: '2026-08-26T18:26:44.000Z',
        transitionOrdinal: 2,
        finishedStages: 1,
      }),
    );

    expect(event?.occurredAt).toBe('2026-08-26T18:26:44.000Z');
  });

  test('two transitions of one run carry two different times', () => {
    const first = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'sync',
        transitionAt: '2026-08-26T18:23:19.000Z',
        transitionOrdinal: 1,
        finishedStages: 0,
      }),
    );
    const second = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'prepare',
        transitionAt: '2026-08-26T18:26:44.000Z',
        transitionOrdinal: 2,
        finishedStages: 1,
      }),
    );

    expect(first?.occurredAt).not.toBe(second?.occurredAt);
  });

  /**
   * A historical attempt carries neither field and must keep the projection it
   * was written under — otherwise re-reading an old lane produces different
   * event ids for events that are already recorded.
   */
  test('an attempt from before these fields projects exactly as it did', () => {
    const event = projectLifecycleEventFromAttempt(
      attemptAt({
        stage: 'prepare',
        transitionAt: null,
        transitionOrdinal: null,
        finishedStages: 1,
      }),
    );

    expect(event?.occurredAt).toBe('2026-08-26T18:23:19.000Z');
    expect(event?.payload.productionStage).toBe('sync');
    expect(event?.payload.transitionOrdinal).toBe(1);
  });
});
