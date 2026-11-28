import { z } from 'zod';
import { canonicalDigest, GitShaSchema, UtcInstantSchema } from '../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  AbandonmentSchema,
  type ReleaseAttempt,
  ReleaseAttemptSchema,
} from '../engine/outcome-schema.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import { RecordedRecoveryReasonSchema } from '../engine/recovery-reason.ts';
import { ReleaseInvocationIdSchema, ReleaseStageSchema } from '../engine/schema-core.ts';
import {
  appendObservationEvent,
  type ObservationJournalRecord,
} from '../node/observation/observation-journal.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  type ReleaseAttemptFinishedEvent,
  ReleaseAttemptFinishedEventSchema,
} from '../progress/progress-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
  sourceNotCaptured,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';
import {
  ReleaseLiveLogReferenceSchema,
  releaseLiveLogReference,
} from './live-log-contract.ts';
import { ReleaseLogArtifactEvidenceSchema } from './log-artifact-contract.ts';
import {
  type ReleaseCommandResult,
  ReleaseOrchestrationStageSchema,
} from './result-schema.ts';

export const ReleaseLifecycleEventPayloadSchema = z.object({
  productRelease: ProductPublicationSchema.optional(),
  releaseContent: ReleaseContentSchema,
  schemaVersion: z.literal(1),
  phase: z.enum(['operator', 'production']),
  state: z.enum([
    'not-launched',
    'running',
    'rehearsed',
    'verified',
    'failed',
    'rejected',
    'no-op',
    /* Closed by the next run because its own process stopped existing. */
    'abandoned',
  ]),
  operatorStage: ReleaseOrchestrationStageSchema.nullable(),
  productionStage: ReleaseStageSchema.nullable(),
  transitionOrdinal: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  evidence: z.object({
    kind: z.enum(['attempt', 'receipt', 'result']),
    path: z.string().nullable(),
  }),
  logArtifact: ReleaseLogArtifactEvidenceSchema.nullable().default(null),
  /** Cleanup evidence is separate from the failed production-stage identity. */
  cleanupLogArtifact: ReleaseLogArtifactEvidenceSchema.nullable().default(null),
  /** Available from the first running transition; never a sealed artifact. */
  liveLogReference: ReleaseLiveLogReferenceSchema.nullable().default(null),
  /*
   * Present exactly when `state` is `abandoned`, and the reason a reader can
   * tell this apart from a refusal: `occurredAt` is backdated to the last
   * moment the run is known to have been alive, so the pair says both when it
   * stopped being trustworthy and when anybody found out.
   */
  abandonment: AbandonmentSchema.default(null),
  releaseIntent: ReleaseIntentEvidenceSchema.default({ status: 'not-provided' }),
  processActivation: ProcessActivationEvidenceSchema.nullable().default(null),
  /** How the attempt ended as far as recovery goes; null where the event is not a terminal one. */
  recovery: z
    .enum(['not-needed', 'rolled-back', 'manual-required', 'unavailable'])
    .nullable()
    .default(null),
  /**
   * Why a release is `manual-required`, from the closed list; a reason added after a reader was
   * written is read as `unrecognized`, so the response is never refused for a value it does not know.
   */
  recoveryReasons: z.array(RecordedRecoveryReasonSchema).default([]),
  /**
   * How a run ended that the node never saw, in the operator's own words: the `attempt.finished`
   * event its progress stream closed with. Present only on an operator transition (`phase:
   * operator`), and only for a release refused before its launcher was invoked — the outcome,
   * the phase and stage it stopped at, the refusal's code and first line, and how the release was
   * named. Optional rather than defaulted, so a production event's body is the one it always was.
   */
  operatorOutcome: ReleaseAttemptFinishedEventSchema.optional(),
  rollback: z
    .strictObject({
      retainedAttemptId: z.uuid(),
      verification: z.enum(['pending', 'not-run', 'failed', 'verified']),
    })
    .optional(),
});

export const ReleaseLifecycleEventSchema = z
  .object({
    eventId: z.string().regex(/^release-lifecycle-[0-9a-f]{64}$/),
    eventType: z.literal('release.lifecycle/v1'),
    occurredAt: UtcInstantSchema,
    observation: ReleaseObservationIdentitySchema,
    invocationId: ReleaseInvocationIdSchema,
    attemptId: z.uuid().nullable(),
    sha: GitShaSchema,
    payload: ReleaseLifecycleEventPayloadSchema,
  })
  .superRefine((event, context) => {
    try {
      assertReleaseContentIdentity(event.payload.releaseContent, {
        sha: event.sha,
        ...(event.payload.productRelease
          ? {
              unitId: event.payload.productRelease.release.unit.id,
              version: event.payload.productRelease.release.version,
            }
          : {}),
      });
    } catch (error) {
      context.addIssue({
        code: 'custom',
        path: ['payload', 'releaseContent'],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
export type ReleaseLifecycleEvent = z.infer<typeof ReleaseLifecycleEventSchema>;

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
  return ReleaseLifecycleEventSchema.parse({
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
  return ReleaseLifecycleEventSchema.parse({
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

export type ReleaseLifecycleEventPayload = z.infer<
  typeof ReleaseLifecycleEventPayloadSchema
>;
