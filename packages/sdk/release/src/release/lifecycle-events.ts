import { canonicalDigest } from '../../../src/canonical-json.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import type { ObservationJournalRecord } from '../node/observation/observation-event-input.ts';
import { appendObservationEvent } from '../node/observation/observation-journal.ts';
import type { ReleaseAttemptFinishedEvent } from '../progress/progress-contract.ts';
import { assertReleaseContentIdentity, sourceNotCaptured } from './content-contract.ts';
import {
  type ReleaseLifecycleEvent,
  StrictReleaseLifecycleEventSchema,
} from './lifecycle-events-contract.ts';
import { releaseLiveLogReference } from './live-log-contract.ts';
import type { ReleaseCommandResult } from './result-schema.ts';
import { buildDeployTimingBreakdown } from './verified-release-event-contract.ts';

function lifecycleId(identity: unknown): string {
  return `release-lifecycle-${canonicalDigest(identity)}`;
}

export function projectLifecycleEventFromAttempt(
  raw: ReleaseAttempt,
  attemptPath: string | null = null,
): ReleaseLifecycleEvent | null {
  const attempt = ReleaseAttemptSchema.parse(raw);
  assertReleaseContentIdentity(attempt.releaseContent, {
    sha: attempt.sha,
    ...(attempt.productRelease
      ? {
          unitId: attempt.productRelease.release.unit.id,
          version: attempt.productRelease.release.version,
        }
      : {}),
  });
  if (!attempt.observation || !attempt.invocationId) return null;
  /*
   * The engine counts its own transitions, and the projection stopped guessing.
   *
   * The ordinal used to be the number of *finished* stages, which is one less
   * than the stage now running — so the artifact lookup below matched the log of
   * the stage that had just ended, and its name replaced the name of the stage
   * actually in flight. On a run whose longest stage takes minutes, the lane
   * therefore showed the previous one for all of it, the first stage appeared
   * twice, and the longest appeared not at all. A historical attempt carries no
   * count of its own and keeps the derivation it was written under.
   */
  const ordinal = attempt.transitionOrdinal ?? attempt.stages.length;
  const identityOf = (evidence: (typeof attempt.logArtifacts)[number]) =>
    evidence.status === 'available' ? evidence.reference : evidence;
  const exactStageArtifact = attempt.logArtifacts.find(
    (evidence) => identityOf(evidence).stage === attempt.stage,
  );
  const ordinalArtifact = attempt.logArtifacts.find(
    (evidence) => identityOf(evidence).transitionOrdinal === ordinal,
  );
  const logArtifact =
    (attempt.status === 'failed' ? exactStageArtifact : ordinalArtifact) ?? null;
  const cleanupLogArtifact =
    attempt.status === 'failed'
      ? (attempt.logArtifacts.find(
          (evidence) => identityOf(evidence).stage === 'cleanup',
        ) ?? null)
      : null;
  const artifactStage =
    logArtifact?.status === 'available'
      ? logArtifact.reference.stage
      : logArtifact?.stage;
  const artifactOrdinal =
    logArtifact?.status === 'available'
      ? logArtifact.reference.transitionOrdinal
      : logArtifact?.transitionOrdinal;
  /*
   * The stage this attempt says it is in, not the stage whose log happens to
   * carry this ordinal. The artifact still supplies the log reference — that is
   * what it is for — but it no longer names the transition.
   */
  const productionStage =
    attempt.status === 'failed'
      ? attempt.stage
      : attempt.transitionOrdinal === null
        ? (artifactStage ?? attempt.stage)
        : attempt.stage;
  const transitionOrdinal =
    attempt.status === 'failed'
      ? (artifactOrdinal ?? ordinal)
      : attempt.transitionOrdinal === null
        ? (artifactOrdinal ?? ordinal)
        : ordinal;
  return StrictReleaseLifecycleEventSchema.parse({
    eventId: lifecycleId({
      phase: 'production',
      attemptId: attempt.attemptId,
      state: attempt.status,
      stage: productionStage,
      ordinal: transitionOrdinal,
    }),
    eventType: 'release.lifecycle/v1',
    /*
     * When the transition happened. `finishedAt` is null for every attempt
     * written while the run is in flight, so this fell through to the run's
     * start and stamped every transition of a nine-minute run with the same
     * moment.
     */
    occurredAt: attempt.transitionAt ?? attempt.finishedAt ?? attempt.startedAt,
    observation: attempt.observation,
    invocationId: attempt.invocationId,
    attemptId: attempt.attemptId,
    sha: attempt.sha,
    payload: {
      ...(attempt.productRelease ? { productRelease: attempt.productRelease } : {}),
      releaseContent: attempt.releaseContent,
      schemaVersion: 1,
      phase: 'production',
      state: attempt.status,
      operatorStage: null,
      productionStage,
      transitionOrdinal,
      plannedStages: attempt.plannedStages,
      evidence: { kind: 'attempt', path: attemptPath },
      logArtifact,
      cleanupLogArtifact,
      liveLogReference: attempt.rollback
        ? null
        : releaseLiveLogReference({
            identity: attempt.observation,
            invocationId: attempt.invocationId,
            attemptId: attempt.attemptId,
            sha: attempt.sha,
          }),
      abandonment: attempt.abandonment,
      releaseIntent: attempt.releaseIntent,
      processActivation: attempt.processActivation,
      recovery: attempt.recovery,
      recoveryReasons: attempt.recoveryReasons,
      command: attempt.command === 'rollback' ? 'rollback' : 'deploy',
      ...(attempt.actor ? { actor: attempt.actor } : {}),
      ...(attempt.attemptNumber !== undefined
        ? { attemptNumber: attempt.attemptNumber }
        : {}),
      ...(attempt.database.migrations ? { migrations: attempt.database.migrations } : {}),
      ...(attempt.status === 'verified' || attempt.status === 'failed'
        ? {
            timing: buildDeployTimingBreakdown({
              stages: attempt.stages,
              freshVerificationDurationMs: attempt.freshVerification?.durationMs ?? 0,
              prepareOperations: attempt.prepareOperations,
              gateEvidence: attempt.gateEvidence,
              ...(attempt.operatorTiming
                ? { operatorTiming: attempt.operatorTiming }
                : {}),
            }),
          }
        : {}),
      ...(attempt.rollback
        ? {
            rollback: {
              retainedAttemptId: attempt.rollback.retainedAttemptId,
              verification: attempt.rollback.verification.status,
            },
          }
        : {}),
    },
  });
}

/**
 * The lifecycle record of a release the node never saw, from the operator's result.
 *
 * A release refused before its launcher was invoked — a source gate, a gate workspace that would
 * not fit, an uncommitted configuration, a transfer that failed — leaves no attempt on the node,
 * so the projection from attempts has nothing to say about it, and the journal its observers
 * read held no trace of it. This is that trace. It is written only for that outcome: a run whose
 * launcher was invoked is told by the node itself, and telling it twice would be two records of
 * one run that could disagree. The outcome is the progress stream's own terminal event, so the
 * stream and the journal name the same stage, code and time; nothing the operator does not know —
 * process activation, recovery, a log on the node — is filled in.
 *
 * The identity names the invocation and its state, so delivering the same outcome again is the
 * same record, and a different outcome of the same invocation is refused as a collision.
 */
export function projectLifecycleEventFromOperatorOutcome(input: {
  result: ReleaseCommandResult;
  finished: ReleaseAttemptFinishedEvent;
}): ReleaseLifecycleEvent | null {
  const { result, finished } = input;
  if (finished.outcome !== 'refused-before-production') return null;
  if (result.status !== 'failed' && result.status !== 'rejected') return null;
  if (!result.observation || !result.invocationId) return null;
  if (finished.invocationId !== result.invocationId)
    throw new Error('operator-outcome-invocation-mismatch');
  /* A byte range of a file on the operator's machine means nothing to a reader of the node's journal. */
  const outcome: ReleaseAttemptFinishedEvent = finished.failure?.output
    ? {
        ...finished,
        failure: { code: finished.failure.code, message: finished.failure.message },
      }
    : finished;
  const state = result.status;
  return StrictReleaseLifecycleEventSchema.parse({
    eventId: lifecycleId({ phase: 'operator', invocationId: result.invocationId, state }),
    eventType: 'release.lifecycle/v1',
    occurredAt: result.finishedAt,
    observation: result.observation,
    invocationId: result.invocationId,
    attemptId: null,
    sha: result.sha,
    payload: {
      releaseContent: sourceNotCaptured(),
      schemaVersion: 1,
      phase: 'operator',
      state,
      operatorStage: result.orchestration.at(-1)?.id ?? null,
      productionStage: null,
      transitionOrdinal: result.orchestration.length,
      plannedStages: result.plannedStages,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
      cleanupLogArtifact: null,
      liveLogReference: null,
      abandonment: null,
      releaseIntent: result.releaseIntent,
      processActivation: null,
      recovery: null,
      recoveryReasons: [],
      operatorOutcome: outcome,
      command: result.command === 'rollback' ? 'rollback' : 'deploy',
      ...(result.actor ? { actor: result.actor } : {}),
      ...(result.attemptNumber !== undefined
        ? { attemptNumber: result.attemptNumber }
        : {}),
      ...(result.timing ? { timing: result.timing } : {}),
    },
  });
}

export async function appendLifecycleEventFromAttempt(input: {
  runtimeRoot: string;
  attempt: ReleaseAttempt;
  attemptPath?: string | null;
}): Promise<ObservationJournalRecord | null> {
  const event = projectLifecycleEventFromAttempt(input.attempt, input.attemptPath);
  return event ? appendObservationEvent(input.runtimeRoot, event) : null;
}
