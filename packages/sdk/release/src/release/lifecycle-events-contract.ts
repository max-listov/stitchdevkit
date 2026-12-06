import { z } from 'zod';
import {
  ReleaseActorSchema,
  ReleaseAttemptNumberSchema,
} from '../../../src/release-actor.ts';
import {
  ReleaseMigrationsAuditSchema,
  ReleaseOperationCommandSchema,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { AbandonmentSchema } from '../engine/abandonment-contract.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import { RecordedRecoveryReasonSchema } from '../engine/recovery-reason.ts';
import { ReleaseInvocationIdSchema, ReleaseStageSchema } from '../engine/schema-core.ts';
import { ReleaseLiveLogReferenceSchema } from '../node/read/read-cursors.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import { ReleaseAttemptFinishedEventSchema } from '../progress/progress-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';
import { ReleaseLogArtifactEvidenceSchema } from './log-artifact-contract.ts';
import { ReleaseOrchestrationStageSchema } from './orchestration-stage.ts';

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
  command: ReleaseOperationCommandSchema.optional(),
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  rollback: z
    .strictObject({
      retainedAttemptId: z.uuid(),
      verification: z.enum(['pending', 'not-run', 'failed', 'verified']),
    })
    .optional(),
});
export type ReleaseLifecycleEventPayload = z.infer<
  typeof ReleaseLifecycleEventPayloadSchema
>;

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
