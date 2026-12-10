import { z } from 'zod';
import {
  ReleaseActorSchema,
  ReleaseAttemptNumberSchema,
} from '../../../src/release-actor.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import {
  ReleaseMigrationsAuditSchema,
  ReleaseOperationCommandSchema,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import { ReleaseStageTimingSchema } from '../engine/schema-core.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';
import { ReleaseVerifiedReceiptReferenceSchema } from './verified-release-event-contract.ts';

const VerifiedEventCandidateSchema = z.object({
  digest: Sha256HexSchema,
  reused: z.boolean(),
});

export const ReleaseVerifiedEventV2PayloadSchema = z.object({
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(2),
  command: ReleaseOperationCommandSchema.optional(),
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  receipt: ReleaseVerifiedReceiptReferenceSchema,
  previousSha: GitShaSchema.nullable(),
  candidate: VerifiedEventCandidateSchema,
  verifiedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  availability: ReleaseAvailabilityEvidenceSchema.optional(),
  processActivation: ProcessActivationEvidenceSchema.nullable().optional(),
  servingDigest: Sha256HexSchema.nullable().optional(),
  publication: RevisionPublicationReceiptContextSchema.nullable().optional(),
  releaseIntent: ReleaseIntentEvidenceSchema.optional(),
  releaseContent: ReleaseContentSchema.optional(),
});

export const ReleaseVerifiedEventV3PayloadSchema = z.object({
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(3),
  command: ReleaseOperationCommandSchema.optional(),
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  receipt: ReleaseVerifiedReceiptReferenceSchema,
  previousSha: GitShaSchema.nullable(),
  candidate: VerifiedEventCandidateSchema,
  verifiedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  availability: ReleaseAvailabilityEvidenceSchema,
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  servingDigest: Sha256HexSchema.nullable().default(null),
  publication: RevisionPublicationReceiptContextSchema.nullable().default(null),
  releaseIntent: ReleaseIntentEvidenceSchema.optional(),
  releaseContent: ReleaseContentSchema.optional(),
});

export function validateOptionalEventContentIdentity(
  event: {
    sha: string;
    payload: {
      releaseContent?: z.infer<typeof ReleaseContentSchema>;
      productRelease?: z.infer<typeof ProductPublicationSchema>;
    };
  },
  context: z.RefinementCtx,
): void {
  if (!event.payload.releaseContent) return;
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
