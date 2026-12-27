import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { RecoveredCutoverHistorySchema } from './cutover/observation-cutover-history-contract.ts';
import { ObservationSourceCollisionSchema } from './observation-source-evidence.ts';
import { NodeReleaseObservationEventSchema } from './release-contract.ts';

const CheckpointSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  runtimeRoot: z.string().startsWith('/'),
  ownerCursor: z
    .string()
    .regex(/^v1-[0-9]{20}$/)
    .nullable(),
  active: z.boolean(),
  /**
   * The node accepted an invocation for this deployment, and follows its
   * journal whether or not the catalog names it.
   *
   * Catalog registration happens after verification, so an application's
   * first release cannot be in the catalog while it is running — and if it
   * fails, it never gets there at all. Sourcing the lane from the catalog
   * alone therefore made the first failure of every new application
   * structurally invisible, which is exactly when someone is watching.
   * Defaulted, so an index written before this field still parses.
   */
  accepted: z.boolean().default(false),
});

export const ControlRecordSchema = z.strictObject({
  kind: z.literal('control'),
  sequence: z.number().int().positive(),
  cursor: z.string().regex(/^nro1_[A-Za-z0-9_-]{43}$/),
  dedupeKey: Sha256HexSchema,
  status: z.enum(['gap', 'corrupt-record', 'unavailable']),
  identity: ReleaseObservationIdentitySchema.nullable(),
  reason: z.enum([
    'source-cursor-expired',
    'source-record-missing',
    'source-record-corrupt',
    'source-identity-mismatch',
    'source-event-invalid',
    'source-unavailable',
    'registration-conflict',
    'source-evidence-collision',
    'source-evidence-unproven',
  ]),
  collision: ObservationSourceCollisionSchema.optional(),
  firstAvailableOwnerCursor: z
    .string()
    .regex(/^v1-[0-9]{20}$/)
    .nullable(),
  resolution: z.strictObject({ receiptId: z.uuid(), duplicateOf: z.string() }).optional(),
});

const EventRecordSchema = z.strictObject({
  kind: z.literal('event'),
  dedupeKey: Sha256HexSchema,
  runtimeRoot: z.string().startsWith('/'),
  event: NodeReleaseObservationEventSchema,
  recovery: z
    .strictObject({ receiptId: z.uuid(), control: ControlRecordSchema })
    .optional(),
});

export const IndexRecordSchema = z.discriminatedUnion('kind', [
  EventRecordSchema,
  ControlRecordSchema,
]);
const LogCursorBindingSchema = z.strictObject({
  reference: z.string().regex(/^nrl1_[A-Za-z0-9_-]{43}$/),
  ownerCursor: z.string().regex(/^v1-[0-9]{20}$/),
});
const LiveLogCursorBindingSchema = z.strictObject({
  reference: z.string().regex(/^rlf1_[A-Za-z0-9_-]{43}$/),
  byteOffset: z.number().int().nonnegative(),
});

export const IndexStateSchema = z.strictObject({
  schema: z.literal('node-release-observation-index/v1'),
  sequence: z.number().int().nonnegative(),
  records: z.array(IndexRecordSchema),
  checkpoints: z.record(z.string(), CheckpointSchema),
  expiredCursors: z.array(z.string().regex(/^nro1_[A-Za-z0-9_-]{43}$/)),
  expiredReferences: z.array(z.string().regex(/^(?:nr[rl]1|rlf1)_[A-Za-z0-9_-]{43}$/)),
  logCursors: z.record(z.string(), LogCursorBindingSchema),
  liveLogCursors: z.record(z.string(), LiveLogCursorBindingSchema).default({}),
  /**
   * Events already held that arrived again, usually in another envelope.
   *
   * Counted rather than refused, and counted rather than dropped in silence:
   * a lane replacing another delivers the same transitions twice, which is
   * ordinary, and an ordinary thing that leaves no trace is a thing nobody
   * can tell from a lane that never delivered. Defaulted, because an index
   * written before this field has to stay readable.
   */
  duplicates: z.number().int().nonnegative().default(0),
  cutoverHistory: z.record(z.string(), RecoveredCutoverHistorySchema).optional(),
});
export type IndexState = z.infer<typeof IndexStateSchema>;
