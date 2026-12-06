import { z } from 'zod';
import {
  ReleaseActorSchema,
  ReleaseAttemptNumberSchema,
} from '../../../src/release-actor.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import {
  ReleaseMigrationsAuditSchema,
  ReleaseOperationCommandSchema,
  type ReleaseOperatorTiming,
  type ReleaseTimingBreakdown,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import {
  type ReleaseGateEvidence,
  ReleaseInvocationIdSchema,
  type ReleaseStageTiming,
  ReleaseStageTimingSchema,
} from '../engine/schema-core.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';

export const ReleaseVerifiedReceiptReferenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sha256: Sha256HexSchema,
  attemptId: z.uuid(),
});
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
  return ReleaseTimingBreakdownSchema.parse({
    scope,
    deployMs,
    gateMs,
    buildMs,
    publishMs,
    totalMs: deployMs + (input.operatorTiming?.preLaunchMs ?? 0),
  });
}

export const ReleaseVerifiedEventV4PayloadSchema = z.strictObject({
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(4),
  command: ReleaseOperationCommandSchema.optional(),
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  receipt: ReleaseVerifiedReceiptReferenceSchema,
  previousSha: GitShaSchema.nullable(),
  candidate: z.strictObject({
    digest: Sha256HexSchema,
    reused: z.boolean(),
  }),
  verifiedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  availability: ReleaseAvailabilityEvidenceSchema,
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  servingDigest: Sha256HexSchema.nullable().default(null),
  publication: RevisionPublicationReceiptContextSchema.nullable().default(null),
  releaseIntent: ReleaseIntentEvidenceSchema,
  releaseContent: ReleaseContentSchema,
});
export type ReleaseVerifiedEventV4Payload = z.infer<
  typeof ReleaseVerifiedEventV4PayloadSchema
>;

export const ReleaseVerifiedEventV4Schema = z
  .strictObject({
    eventId: z.string().regex(/^release-verified-[0-9a-f]{64}$/),
    eventType: z.literal('release.verified/v4'),
    occurredAt: UtcInstantSchema,
    observation: ReleaseObservationIdentitySchema,
    invocationId: ReleaseInvocationIdSchema,
    attemptId: z.uuid(),
    sha: GitShaSchema,
    payload: ReleaseVerifiedEventV4PayloadSchema,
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
export type ReleaseVerifiedEventV4 = z.infer<typeof ReleaseVerifiedEventV4Schema>;
