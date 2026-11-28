import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  canonicalDigest,
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/index.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleaseLifecycleReceiptSchema } from '../engine/outcome-schema.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseStageTimingSchema,
} from '../engine/schema-core.ts';
import {
  appendObservationEvent,
  ObservationEventInputSchema,
  type ObservationJournalRecord,
  readObservationEventById,
} from '../node/observation/observation-journal.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';

const ReleaseVerifiedReceiptReferenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sha256: Sha256HexSchema,
  attemptId: z.uuid(),
});

export const ReleaseVerifiedEventV4PayloadSchema = z.strictObject({
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(4),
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

export async function projectVerifiedReleaseEvent(input: {
  receiptPath: string;
}): Promise<ReleaseVerifiedEventV4 | null> {
  const bytes = await readFile(input.receiptPath, 'utf8');
  const receipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(bytes));
  assertReleaseContentIdentity(receipt.releaseContent, {
    sha: receipt.sha,
    ...(receipt.productRelease
      ? {
          unitId: receipt.productRelease.release.unit.id,
          version: receipt.productRelease.release.version,
        }
      : {}),
  });
  if (!receipt.observation || !receipt.invocationId) return null;
  const receiptDigest = sha256Hex(bytes);
  const eventId = `release-verified-${canonicalDigest({ attemptId: receipt.attemptId, status: receipt.status })}`;
  const durationMs =
    receipt.stages.reduce((sum, stage) => sum + stage.durationMs, 0) +
    receipt.freshVerification.durationMs;
  return ReleaseVerifiedEventV4Schema.parse({
    eventId,
    eventType: 'release.verified/v4',
    occurredAt: receipt.verifiedAt,
    observation: receipt.observation,
    invocationId: receipt.invocationId,
    attemptId: receipt.attemptId,
    sha: receipt.sha,
    payload: {
      schemaVersion: 4,
      receipt: {
        schemaVersion: 1,
        sha256: receiptDigest,
        attemptId: receipt.attemptId,
      },
      previousSha: receipt.previousSha,
      candidate: { digest: receipt.candidateDigest, reused: receipt.candidateReused },
      verifiedAt: receipt.verifiedAt,
      durationMs,
      plannedStages: receipt.plannedStages,
      stages: receipt.stages,
      availability: receipt.availability,
      processActivation: receipt.processActivation,
      servingDigest: receipt.servingDigest,
      publication: receipt.publication,
      ...(receipt.productRelease ? { productRelease: receipt.productRelease } : {}),
      releaseIntent: receipt.releaseIntent,
      releaseContent: receipt.releaseContent,
    },
  });
}

/** Reads the already durable receipt; retry is idempotent by deterministic eventId. */
export async function appendVerifiedReleaseEventFromReceipt(input: {
  runtimeRoot: string;
  receiptPath: string;
}): Promise<ObservationJournalRecord | null> {
  const event = await projectVerifiedReleaseEvent({ receiptPath: input.receiptPath });
  if (!event) return null;
  const existing = await readObservationEventById(input.runtimeRoot, event.eventId);
  if (existing) {
    const verified = ReleaseVerifiedEventV4Schema.parse(
      ObservationEventInputSchema.parse(existing),
    );
    if (
      verified.attemptId !== event.attemptId ||
      verified.sha !== event.sha ||
      verified.payload.receipt.sha256 !== event.payload.receipt.sha256
    ) {
      throw new Error(`Verified release event identity collision: ${event.eventId}`);
    }
    return existing;
  }
  return appendObservationEvent(input.runtimeRoot, event);
}

export async function reconcileVerifiedReleaseEvents(runtimeRoot: string): Promise<{
  inspected: number;
  appended: number;
  skipped: number;
  failures: Array<{ receipt: string; detail: string }>;
}> {
  const receiptsRoot = path.join(runtimeRoot, 'state/runtime/receipts');
  let names: string[] = [];
  try {
    names = (await readdir(receiptsRoot)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  let appended = 0;
  let skipped = 0;
  const failures: Array<{ receipt: string; detail: string }> = [];
  for (const name of names) {
    const receiptPath = path.join(receiptsRoot, name);
    try {
      const record = await appendVerifiedReleaseEventFromReceipt({
        runtimeRoot,
        receiptPath,
      });
      if (record) appended += 1;
      else skipped += 1;
    } catch (error) {
      failures.push({
        receipt: name,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { inspected: names.length, appended, skipped, failures };
}

export type ReleaseVerifiedEventV4Payload = z.infer<
  typeof ReleaseVerifiedEventV4PayloadSchema
>;
