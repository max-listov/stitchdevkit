import { z } from 'zod';
import { ActorSchema, StrictActorSchema } from '../../../src/actor.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import {
  ReleaseAttemptNumberSchema,
  ReleaseMigrationsAuditSchema,
  ReleaseOperationCommandSchema,
  type ReleaseOperatorTiming,
  type ReleaseTimingBreakdown,
  ReleaseTimingBreakdownSchema,
  StrictReleaseMigrationsAuditSchema,
  StrictReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import {
  type ReleaseGateEvidence,
  type ReleaseStageTiming,
  ReleaseStageTimingSchema,
} from '../engine/schema-core.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ObservationProcessActivationEvidenceSchema } from '../process/observation-process-activation.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
  StrictReleaseContentSchema,
} from './content-contract.ts';
import {
  ReleaseIntentEvidenceSchema,
  StrictReleaseIntentEvidenceSchema,
} from './intent-evidence.ts';

const ReleaseVerifiedReceiptReferenceShape = {
  schemaVersion: z.literal(1),
  sha256: Sha256HexSchema,
  attemptId: z.uuid(),
};
export const ReleaseVerifiedReceiptReferenceSchema = z.object(
  ReleaseVerifiedReceiptReferenceShape,
);
const StrictReleaseVerifiedReceiptReferenceSchema = z.strictObject(
  ReleaseVerifiedReceiptReferenceShape,
);
export type ReleaseVerifiedReceiptReference = z.infer<
  typeof ReleaseVerifiedReceiptReferenceSchema
>;

/**
 * Derive a unified `ReleaseTimingBreakdown` from node-measured stage/prepare durations and
 * optional single-host operator pre-launch timing.
 */
export function buildDeployTimingBreakdown(input: {
  stages: readonly ReleaseStageTiming[];
  freshVerificationDurationMs: number;
  prepareOperations: ReadonlyArray<{ id: string; durationMs: number }>;
  gateEvidence: ReleaseGateEvidence | null;
  operatorTiming?: ReleaseOperatorTiming;
}): ReleaseTimingBreakdown {
  const deployMs =
    input.stages.reduce((sum, stage) => sum + stage.durationMs, 0) +
    input.freshVerificationDurationMs;
  const nodePrepareGateOps =
    input.gateEvidence?.mode === 'executed' ||
    input.gateEvidence?.mode === 'split-executed'
      ? input.prepareOperations.filter((operation) => operation.id === 'gate-execution')
      : [];
  const dbGateStage = input.stages.find((stage) => stage.id === 'database-gates');
  const nodeGateMs =
    nodePrepareGateOps.length > 0 || dbGateStage !== undefined
      ? nodePrepareGateOps.reduce((sum, op) => sum + op.durationMs, 0) +
        (dbGateStage?.durationMs ?? 0)
      : null;
  const operatorGateMs = input.operatorTiming?.gateMs ?? null;
  const gateMs =
    operatorGateMs !== null || nodeGateMs !== null
      ? (operatorGateMs ?? 0) + (nodeGateMs ?? 0)
      : null;
  const buildStage = input.stages.find((stage) => stage.id === 'build');
  const buildPrepareOp =
    input.prepareOperations.find((op) => op.id === 'build-execution') ??
    input.prepareOperations.find((op) => op.id === 'prewarm-build');
  const buildMs =
    buildStage?.durationMs ??
    buildPrepareOp?.durationMs ??
    input.operatorTiming?.buildMs ??
    null;
  const publishMs = input.operatorTiming?.publishMs ?? null;
  const scope =
    input.operatorTiming?.includesSourceGates === true || nodeGateMs !== null
      ? 'full-pipeline'
      : 'deploy-only';
  return StrictReleaseTimingBreakdownSchema.parse({
    scope,
    deployMs,
    gateMs,
    buildMs,
    publishMs,
    totalMs: deployMs + (input.operatorTiming?.preLaunchMs ?? 0),
  });
}

const VerifiedCandidateShape = {
  digest: Sha256HexSchema,
  reused: z.boolean(),
};

const ReleaseVerifiedEventV4PayloadCommonShape = {
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(4),
  command: ReleaseOperationCommandSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  previousSha: GitShaSchema.nullable(),
  verifiedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  availability: ReleaseAvailabilityEvidenceSchema,
  servingDigest: Sha256HexSchema.nullable().default(null),
  publication: RevisionPublicationReceiptContextSchema.nullable().default(null),
};

export const ReleaseVerifiedEventV4PayloadSchema = z.object({
  ...ReleaseVerifiedEventV4PayloadCommonShape,
  processActivation: ObservationProcessActivationEvidenceSchema.nullable(),
  actor: ActorSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  receipt: ReleaseVerifiedReceiptReferenceSchema,
  candidate: z.object(VerifiedCandidateShape),
  releaseIntent: ReleaseIntentEvidenceSchema,
  releaseContent: ReleaseContentSchema,
});

const StrictReleaseVerifiedEventV4PayloadSchema = z.strictObject({
  ...ReleaseVerifiedEventV4PayloadCommonShape,
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  actor: StrictActorSchema.optional(),
  migrations: StrictReleaseMigrationsAuditSchema.optional(),
  timing: StrictReleaseTimingBreakdownSchema.optional(),
  receipt: StrictReleaseVerifiedReceiptReferenceSchema,
  candidate: z.strictObject(VerifiedCandidateShape),
  releaseIntent: StrictReleaseIntentEvidenceSchema,
  releaseContent: StrictReleaseContentSchema,
});

export type ReleaseVerifiedEventV4Payload = z.infer<
  typeof ReleaseVerifiedEventV4PayloadSchema
>;

const ReleaseVerifiedEventV4CommonShape = {
  eventId: z.string().regex(/^release-verified-[0-9a-f]{64}$/),
  eventType: z.literal('release.verified/v4'),
  occurredAt: UtcInstantSchema,
  observation: ReleaseObservationIdentitySchema,
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  sha: GitShaSchema,
};

function refineVerifiedEventV4(
  event: {
    sha: string;
    payload: {
      releaseContent: z.infer<typeof ReleaseContentSchema>;
      productRelease?: z.infer<typeof ProductPublicationSchema>;
    };
  },
  context: z.RefinementCtx,
): void {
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
}

export const ReleaseVerifiedEventV4Schema = z
  .object({
    ...ReleaseVerifiedEventV4CommonShape,
    payload: ReleaseVerifiedEventV4PayloadSchema,
  })
  .superRefine(refineVerifiedEventV4);

/** Strict producer-side verified release event schema enforced when projecting receipts. */
export const StrictReleaseVerifiedEventV4Schema = z
  .strictObject({
    ...ReleaseVerifiedEventV4CommonShape,
    payload: StrictReleaseVerifiedEventV4PayloadSchema,
  })
  .superRefine(refineVerifiedEventV4);

export type ReleaseVerifiedEventV4 = z.infer<typeof ReleaseVerifiedEventV4Schema>;
