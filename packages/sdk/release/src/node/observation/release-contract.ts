import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { ApplicationStopReadyEventSchema } from '../../managed-application/application-stop-ready-contract.ts';
import { collectUnknownProcessActivationKeys } from '../../process/observation-process-activation.ts';
import { ReleaseLifecycleEventSchema } from '../../release/lifecycle-events-contract.ts';
import {
  ReleaseLogArtifactReadResultSchema,
  StageLogEntrySchema,
} from '../../release/log-artifact-contract.ts';
import { ReleaseVerifiedEventV4Schema } from '../../release/verified-release-event-contract.ts';
import { VerifiedReleaseReceiptReadResultSchema } from '../../release/verified-release-receipt-contract.ts';
import {
  NodeReleaseLogCursorSchema,
  NodeReleaseLogReferenceSchema,
  NodeReleaseObservationCursorSchema,
  NodeReleaseReceiptReferenceSchema,
} from '../read/read-cursors.ts';
import { NodeReleaseArtifactRelocationSchema } from '../read/read-inputs.ts';
import {
  NodeReleaseSourceEvidenceSchema,
  ObservationSourceCollisionSchema,
} from './observation-source-evidence.ts';

const MAX_NODE_RELEASE_OBSERVATION_PAGE_RECORDS = 500;
export const MAX_NODE_RELEASE_OBSERVATION_PAGE_BYTES = 1_048_576;

export const NodeReleaseSourceEventSchema = z.discriminatedUnion('eventType', [
  ApplicationStopReadyEventSchema,
  ReleaseLifecycleEventSchema,
  ReleaseVerifiedEventV4Schema,
]);

export const NodeReleaseObservationEventSchema = z
  .object({
    schema: z.literal('node-release-observation-event/v1'),
    sequence: z.number().int().positive(),
    cursor: NodeReleaseObservationCursorSchema,
    identity: ReleaseObservationIdentitySchema,
    ownerCursor: z.string().regex(/^v1-[0-9]{20}$/),
    eventId: z.string().min(1).max(200),
    invocationId: z.string().min(1),
    attemptId: z.uuid().nullable(),
    sha: GitShaSchema,
    event: NodeReleaseSourceEventSchema,
    receiptReference: NodeReleaseReceiptReferenceSchema.nullable(),
    logReference: NodeReleaseLogReferenceSchema.nullable(),
    /** Returned only when the caller explicitly requests the source-evidence contract. */
    sourceEvidence: NodeReleaseSourceEvidenceSchema.optional(),
  })
  .superRefine((value, context) => {
    const source = value.sourceEvidence?.source;
    if (!source) return;
    if (
      source.ownerCursor !== value.ownerCursor ||
      source.identity.projectId !== value.identity.projectId ||
      source.identity.deploymentId !== value.identity.deploymentId ||
      source.identity.environment !== value.identity.environment ||
      source.record.eventId !== value.eventId ||
      source.record.invocationId !== value.invocationId ||
      source.record.attemptId !== value.attemptId ||
      source.record.sha !== value.sha
    )
      context.addIssue({
        code: 'custom',
        path: ['sourceEvidence'],
        message: 'Node source evidence does not belong to this event identity/cursor',
      });
  });
export type NodeReleaseObservationEvent = z.infer<
  typeof NodeReleaseObservationEventSchema
>;

/**
 * What the reader saw that it does not understand.
 *
 * The node's release state has two writers on different upgrade clocks: a
 * consumer writes it through the engine vendored in its release runner, the
 * node reads it through its installed surface, and nothing makes those two move
 * together. Measured on a live node: one project released with a newer suite,
 * the shared index gained one additive key, and every read of the lane — for
 * every application on that node, including ones that never upgraded — failed
 * with a raw parse error inside the owner's own command. The lane was not
 * degraded, it was dead, and the panel that shows release evidence had shown
 * nothing for a day with no indication of why.
 *
 * So an unknown key is data about the writer, not a fault. The read succeeds
 * without it and says where it was: `state-newer-than-reader` names the
 * condition, and the keys name what this reader is too old to carry.
 */
const NodeReleaseObservationNoticeSchema = z.object({
  kind: z.literal('state-newer-than-reader'),
  unknownKeys: z.array(z.string().min(1)).min(1),
});
export type NodeReleaseObservationNotice = z.infer<
  typeof NodeReleaseObservationNoticeSchema
>;

const NodeReleaseObservationOutcomeBaseSchema = z.object({
  schema: z.literal('node-release-observation-page/v1'),
  /* Present only when the persisted state carried something this reader lacks. */
  notice: NodeReleaseObservationNoticeSchema.optional(),
});

const NodeReleaseObservationRetirementResolutionSchema = z.object({
  kind: z.literal('deployment-retired'),
  receiptDigest: Sha256HexSchema,
  completedAt: UtcInstantSchema,
  revision: z.number().int().nonnegative(),
});
export type NodeReleaseObservationRetirementResolution = z.infer<
  typeof NodeReleaseObservationRetirementResolutionSchema
>;

/** Persist the historical refusal and its resolution before advancing exactly one control. */
const NodeReleaseObservationResolvedControlSchema =
  NodeReleaseObservationOutcomeBaseSchema.extend({
    status: z.literal('resolved-control'),
    originalStatus: z.literal('unavailable'),
    reason: z.literal('source-unavailable'),
    identity: ReleaseObservationIdentitySchema,
    cursor: NodeReleaseObservationCursorSchema,
    nextCursor: NodeReleaseObservationCursorSchema,
    resolution: NodeReleaseObservationRetirementResolutionSchema,
  }).refine((value) => value.nextCursor === value.cursor, {
    error: 'A resolved control advances only over its own cursor',
    path: ['nextCursor'],
  });

const NodeReleaseObservationPageUnionSchema = z.discriminatedUnion('status', [
  NodeReleaseObservationResolvedControlSchema,
  NodeReleaseObservationOutcomeBaseSchema.extend({
    status: z.literal('ok'),
    records: z
      .array(NodeReleaseObservationEventSchema)
      .max(MAX_NODE_RELEASE_OBSERVATION_PAGE_RECORDS),
    byteLength: z
      .number()
      .int()
      .nonnegative()
      .max(MAX_NODE_RELEASE_OBSERVATION_PAGE_BYTES),
    nextCursor: NodeReleaseObservationCursorSchema.nullable(),
  }),
  NodeReleaseObservationOutcomeBaseSchema.extend({
    status: z.literal('expired-cursor'),
    firstAvailableCursor: NodeReleaseObservationCursorSchema.nullable(),
  }),
  NodeReleaseObservationOutcomeBaseSchema.extend({
    status: z.literal('gap'),
    cursor: NodeReleaseObservationCursorSchema,
    identity: ReleaseObservationIdentitySchema,
    reason: z.enum(['source-cursor-expired', 'source-record-missing']),
    firstAvailableOwnerCursor: z
      .string()
      .regex(/^v1-[0-9]{20}$/)
      .nullable(),
  }),
  NodeReleaseObservationOutcomeBaseSchema.extend({
    status: z.literal('corrupt-record'),
    cursor: NodeReleaseObservationCursorSchema.nullable(),
    identity: ReleaseObservationIdentitySchema.nullable(),
    reason: z.enum([
      'node-record-invalid',
      'source-record-corrupt',
      'source-identity-mismatch',
      'source-event-invalid',
      'record-oversized',
      'source-evidence-collision',
      'source-evidence-unproven',
      'source-evidence-invalid',
    ]),
    collision: ObservationSourceCollisionSchema.optional(),
  }),
  NodeReleaseObservationOutcomeBaseSchema.extend({
    status: z.literal('unavailable'),
    cursor: NodeReleaseObservationCursorSchema.nullable(),
    identity: ReleaseObservationIdentitySchema.nullable(),
    reason: z.enum(['source-unavailable', 'registration-conflict', 'index-unavailable']),
    /**
     * Present when the source is no longer followed and its retirement has no receipt: the command
     * that completes it, after which this refusal resolves.
     */
    retireCommand: z.string().min(1).max(512).optional(),
    /**
     * Present when the source is followed and its journal went back behind what the node read of
     * it — removed, or removed and begun again: the owner's command that seals the loss and follows
     * the new journal, after which the source's records flow again behind an explicit `gap`.
     */
    repairCommand: z.string().min(1).max(512).optional(),
  }),
]);

function collectUnknownObservationPageKeys(
  page: z.infer<typeof NodeReleaseObservationPageUnionSchema>,
): string[] {
  if (page.status !== 'ok') return [];
  const found = new Set<string>();
  for (const record of page.records) {
    if (
      record.event.eventType !== 'release.lifecycle/v1' &&
      record.event.eventType !== 'release.verified/v4'
    ) {
      continue;
    }
    if (record.event.payload.processActivation !== null) {
      collectUnknownProcessActivationKeys(
        record.event.payload.processActivation,
        'event.payload.processActivation',
        found,
      );
    }
  }
  return [...found].sort();
}

export const NodeReleaseObservationPageSchema =
  NodeReleaseObservationPageUnionSchema.transform((page) => {
    const unknownKeys = collectUnknownObservationPageKeys(page);
    if (unknownKeys.length === 0) return page;
    const merged = [
      ...new Set([...(page.notice?.unknownKeys ?? []), ...unknownKeys]),
    ].sort();
    const notice: NodeReleaseObservationNotice = {
      kind: 'state-newer-than-reader',
      unknownKeys: merged,
    };
    return {
      ...page,
      notice,
    };
  });
export type NodeReleaseObservationPage = z.infer<typeof NodeReleaseObservationPageSchema>;

export const NodeReleaseObservationReadInputSchema = z.strictObject({
  after: NodeReleaseObservationCursorSchema.nullable().default(null),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_NODE_RELEASE_OBSERVATION_PAGE_RECORDS)
    .default(100),
  includeSourceEvidence: z.boolean().optional(),
});
export type NodeReleaseObservationReadInput = z.input<
  typeof NodeReleaseObservationReadInputSchema
>;

export const NodeReleaseReceiptReadResultSchema = z.discriminatedUnion('status', [
  z.object({
    schema: z.literal('node-release-receipt-read/v1'),
    status: z.literal('resolved'),
    reference: NodeReleaseReceiptReferenceSchema,
    relocation: NodeReleaseArtifactRelocationSchema.optional(),
    nodeCursor: NodeReleaseObservationCursorSchema,
    identity: ReleaseObservationIdentitySchema,
    result: VerifiedReleaseReceiptReadResultSchema,
  }),
  z.object({
    schema: z.literal('node-release-receipt-read/v1'),
    status: z.enum(['unknown-reference', 'expired-reference']),
  }),
]);

export type NodeReleaseReceiptReadResult = z.infer<
  typeof NodeReleaseReceiptReadResultSchema
>;

const NodeReleaseLogOkSchema = z.object({
  status: z.literal('ok'),
  entries: z.array(StageLogEntrySchema),
  returnedBytes: z.number().int().nonnegative(),
  nextCursor: NodeReleaseLogCursorSchema.nullable(),
  truncated: z.boolean(),
});
export const NodeReleaseLogReadResultSchema = z.discriminatedUnion('status', [
  z.object({
    schema: z.literal('node-release-log-read/v1'),
    status: z.literal('resolved'),
    reference: NodeReleaseLogReferenceSchema,
    relocation: NodeReleaseArtifactRelocationSchema.optional(),
    nodeCursor: NodeReleaseObservationCursorSchema,
    identity: ReleaseObservationIdentitySchema,
    result: z.union([NodeReleaseLogOkSchema, ReleaseLogArtifactReadResultSchema]),
  }),
  z.object({
    schema: z.literal('node-release-log-read/v1'),
    status: z.enum(['unknown-reference', 'expired-reference', 'invalid-cursor']),
  }),
]);

export type NodeReleaseLogReadResult = z.infer<typeof NodeReleaseLogReadResultSchema>;

export const NodeReleaseObservationReconcileResultSchema = z.object({
  schema: z.literal('node-release-observation-reconcile/v1'),
  catalogRevision: z.number().int().nonnegative(),
  inspectedSources: z.number().int().nonnegative(),
  appendedRecords: z.number().int().nonnegative(),
  duplicateRecords: z.number().int().nonnegative(),
  retiredSources: z.number().int().nonnegative(),
  notification: z.enum(['not-configured', 'not-needed', 'delivered', 'failed']),
});
export type NodeReleaseObservationReconcileResult = z.infer<
  typeof NodeReleaseObservationReconcileResultSchema
>;

export type NodeReleaseSourceEvent = z.infer<typeof NodeReleaseSourceEventSchema>;
