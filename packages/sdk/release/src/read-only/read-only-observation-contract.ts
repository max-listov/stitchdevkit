import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  NodeReleaseLogReferenceSchema,
  NodeReleaseObservationCursorSchema,
  NodeReleaseReceiptReferenceSchema,
} from '../node/read/read-cursors.ts';

const CompatibleObservationRecordSchema = z.looseObject({
  schema: z.literal('node-release-observation-event/v1'),
  sequence: z.number().int().positive(),
  cursor: NodeReleaseObservationCursorSchema,
  identity: ReleaseObservationIdentitySchema,
  ownerCursor: z.string().regex(/^v1-[0-9]{20}$/),
  eventId: z.string().min(1).max(200),
  invocationId: z.string().min(1),
  attemptId: z.uuid().nullable(),
  sha: GitShaSchema,
  event: z.unknown(),
  receiptReference: NodeReleaseReceiptReferenceSchema.nullable(),
  logReference: NodeReleaseLogReferenceSchema.nullable(),
});

const CompatibleObservationPageBaseSchema = z.looseObject({
  schema: z.literal('node-release-observation-page/v1'),
});

export const CompatibleObservationPageSchema = z.discriminatedUnion('status', [
  CompatibleObservationPageBaseSchema.extend({
    status: z.literal('ok'),
    records: z.array(CompatibleObservationRecordSchema).max(500),
    byteLength: z.number().int().nonnegative().max(1_048_576),
    nextCursor: NodeReleaseObservationCursorSchema.nullable(),
  }),
  CompatibleObservationPageBaseSchema.extend({
    status: z.literal('expired-cursor'),
    firstAvailableCursor: NodeReleaseObservationCursorSchema.nullable(),
  }),
  CompatibleObservationPageBaseSchema.extend({
    status: z.literal('gap'),
    cursor: NodeReleaseObservationCursorSchema,
    identity: ReleaseObservationIdentitySchema,
    reason: z.enum(['source-cursor-expired', 'source-record-missing']),
    firstAvailableOwnerCursor: z
      .string()
      .regex(/^v1-[0-9]{20}$/)
      .nullable(),
  }),
  CompatibleObservationPageBaseSchema.extend({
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
  }),
  CompatibleObservationPageBaseSchema.extend({
    status: z.literal('unavailable'),
    cursor: NodeReleaseObservationCursorSchema.nullable(),
    identity: ReleaseObservationIdentitySchema.nullable(),
    reason: z.enum(['source-unavailable', 'registration-conflict', 'index-unavailable']),
  }),
  /* A retired deployment's refusal, resolved by the owner: it advances over its own cursor only. */
  CompatibleObservationPageBaseSchema.extend({
    status: z.literal('resolved-control'),
    originalStatus: z.literal('unavailable'),
    reason: z.literal('source-unavailable'),
    identity: ReleaseObservationIdentitySchema,
    cursor: NodeReleaseObservationCursorSchema,
    nextCursor: NodeReleaseObservationCursorSchema,
    resolution: z.looseObject({
      kind: z.literal('deployment-retired'),
      receiptDigest: Sha256HexSchema,
      completedAt: UtcInstantSchema,
      revision: z.number().int().nonnegative(),
    }),
  }).refine((value) => value.nextCursor === value.cursor, {
    error: 'A resolved control advances only over its own cursor',
    path: ['nextCursor'],
  }),
]);
