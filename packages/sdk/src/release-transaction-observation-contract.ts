import { z } from 'zod';
import { ReleaseVersionSchema } from './release-version.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

export const ReleaseTransactionCursorSchema = z
  .string()
  .regex(/^crt1_[A-Za-z0-9_-]{43}$/);

export const ReleaseTransactionStageSchema = z.enum([
  'candidate-sealed',
  'gates-running',
  'gates-passed',
  'tagged',
  'origin-staged',
  'version-published',
  'channel-promoted',
  'origin-verified',
  'release-verified',
]);
export const RELEASE_TRANSACTION_STAGES = ReleaseTransactionStageSchema.options;
export const ReleaseTransactionPlannedStagesSchema = z.tuple([
  z.literal('candidate-sealed'),
  z.literal('gates-running'),
  z.literal('gates-passed'),
  z.literal('tagged'),
  z.literal('origin-staged'),
  z.literal('version-published'),
  z.literal('channel-promoted'),
  z.literal('origin-verified'),
  z.literal('release-verified'),
]);

export const ReleaseGateCommandSchema = z.enum([
  'bun install --frozen-lockfile',
  'bun run gates',
  'bun run release:smoke',
]);
const ReleaseGateCommandsSchema = z.tuple([
  z.literal('bun install --frozen-lockfile'),
  z.literal('bun run gates'),
  z.literal('bun run release:smoke'),
]);
export const ReleaseGateEvidenceSchema = z.strictObject({
  command: ReleaseGateCommandSchema,
  logDigest: Sha256HexSchema,
  bytes: z.number().int().nonnegative().max(1_048_576),
});

const ReleaseReceiptSharedShape = {
  invocationId: z.uuid(),
  version: ReleaseVersionSchema,
  candidateSha: GitShaSchema,
  tag: z.string().regex(/^v\d+\.\d+\.\d+$/),
  tagObject: GitShaSchema,
  suiteDigest: Sha256HexSchema,
  releaseDigest: Sha256HexSchema,
  channel: z.literal('stable'),
  plannedStages: ReleaseTransactionPlannedStagesSchema,
  gates: ReleaseGateCommandsSchema,
  sealedAt: UtcInstantSchema,
  attestationCreatedAt: UtcInstantSchema,
};
const ReleaseReceiptContentV1Schema = z.object({
  schemaVersion: z.literal(1),
  ...ReleaseReceiptSharedShape,
});
const ReleaseReceiptContentV2Schema = z.object({
  schemaVersion: z.literal(2),
  ...ReleaseReceiptSharedShape,
  gateEvidence: z.tuple([
    ReleaseGateEvidenceSchema,
    ReleaseGateEvidenceSchema,
    ReleaseGateEvidenceSchema,
  ]),
});
export const ReleaseReceiptContentSchema = z.discriminatedUnion('schemaVersion', [
  ReleaseReceiptContentV1Schema,
  ReleaseReceiptContentV2Schema,
]);
const ReleaseReceiptEvidenceShape = {
  receiptDigest: Sha256HexSchema,
  channelStatementDigest: Sha256HexSchema,
  channelRevision: z.number().int().positive(),
  verifiedAt: UtcInstantSchema,
  signature: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
};
export const ReleaseReceiptSchema = z.discriminatedUnion('schemaVersion', [
  z.strictObject({
    ...ReleaseReceiptContentV1Schema.shape,
    ...ReleaseReceiptEvidenceShape,
  }),
  z.strictObject({
    ...ReleaseReceiptContentV2Schema.shape,
    ...ReleaseReceiptEvidenceShape,
  }),
]);
export type ReleaseReceipt = z.infer<typeof ReleaseReceiptSchema>;

const ReleaseTransactionMirrorProjectionSchema = z.strictObject({
  status: z.enum(['disabled', 'mirror-pending', 'mirrored', 'mirror-failed']),
  observedAt: UtcInstantSchema,
  attemptCount: z.number().int().nonnegative(),
  projectionDigest: Sha256HexSchema.nullable().default(null),
});
const ReleaseTransactionLogReferenceSchema = z.strictObject({
  command: ReleaseGateCommandSchema,
  digest: Sha256HexSchema,
  bytes: z.number().int().nonnegative().max(1_048_576),
});
export const CanonicalReleaseTransactionEventSchema = z.strictObject({
  schema: z.literal('canonical-release-transaction-event/v1'),
  cursor: ReleaseTransactionCursorSchema,
  eventId: Sha256HexSchema,
  eventKind: z.enum(['transition', 'terminal', 'mirror']).default('transition'),
  occurredAt: UtcInstantSchema,
  ownerSequence: z.number().int().positive(),
  invocationId: z.uuid(),
  version: ReleaseVersionSchema,
  candidateSha: GitShaSchema,
  intentDigest: Sha256HexSchema,
  stage: ReleaseTransactionStageSchema,
  transitionRevision: z.number().int().positive(),
  transitionDigest: Sha256HexSchema,
  previousTransitionDigest: Sha256HexSchema.nullable(),
  plannedStages: ReleaseTransactionPlannedStagesSchema,
  suiteDigest: Sha256HexSchema.nullable(),
  releaseDigest: Sha256HexSchema.nullable(),
  receiptDigest: Sha256HexSchema.nullable(),
  channelStatementDigest: Sha256HexSchema.nullable(),
  channelRevision: z.number().int().positive().nullable(),
  terminalOutcome: z
    .enum(['identity-incomplete', 'failed', 'fenced', 'release-verified'])
    .nullable(),
  receiptReference: z
    .strictObject({ digest: Sha256HexSchema, invocationId: z.uuid() })
    .nullable(),
  logReferences: z.array(ReleaseTransactionLogReferenceSchema).max(3),
  mirror: ReleaseTransactionMirrorProjectionSchema.nullable(),
});
export type CanonicalReleaseTransactionEvent = z.infer<
  typeof CanonicalReleaseTransactionEventSchema
>;

export const CanonicalReleaseTransactionReadOutcomeSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ok'),
      events: z.array(CanonicalReleaseTransactionEventSchema).max(100),
      nextCursor: ReleaseTransactionCursorSchema.nullable(),
    }),
    z.strictObject({ status: z.literal('expired-cursor') }),
    z.strictObject({
      status: z.literal('gap'),
      expectedSequence: z.number().int().positive(),
    }),
    z.strictObject({
      status: z.literal('corrupt-record'),
      cursor: ReleaseTransactionCursorSchema.nullable(),
    }),
    /*
     * `unavailable` used to be the whole answer, and it swallowed its own
     * cause: a missing lane, an unreadable file, a directory the reconciliation
     * choked on and a record that would not parse all arrived as the same word.
     * Measured: a command that projects this lane into the release ledger got
     * `unavailable` on the first page and there was no way to learn why without
     * editing this file. The detail is bounded and additive, so an older reader
     * keeps reading exactly what it read before.
     */
    z.strictObject({
      status: z.literal('unavailable'),
      detail: z.string().max(512).optional(),
    }),
  ],
);
export type CanonicalReleaseTransactionReadOutcome = z.infer<
  typeof CanonicalReleaseTransactionReadOutcomeSchema
>;

export const ReleaseTransactionReceiptReadOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    digest: Sha256HexSchema,
    bytes: z.string().max(1_048_576),
    receipt: ReleaseReceiptSchema,
  }),
  z.strictObject({ status: z.literal('expired') }),
  z.strictObject({ status: z.literal('unknown-reference') }),
  z.strictObject({ status: z.literal('oversized') }),
  z.strictObject({ status: z.literal('digest-mismatch') }),
  z.strictObject({ status: z.literal('invalid-receipt') }),
  z.strictObject({ status: z.literal('unavailable') }),
]);
export type ReleaseTransactionReceiptReadOutcome = z.infer<
  typeof ReleaseTransactionReceiptReadOutcomeSchema
>;

export const ReleaseTransactionLogReadOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    digest: Sha256HexSchema,
    bytes: z.string().max(1_048_576),
    lines: z.number().int().nonnegative(),
    next: ReleaseTransactionCursorSchema.nullable(),
  }),
  z.strictObject({ status: z.literal('expired') }),
  z.strictObject({ status: z.literal('unknown-reference') }),
  z.strictObject({ status: z.literal('oversized') }),
  z.strictObject({ status: z.literal('digest-mismatch') }),
  z.strictObject({ status: z.literal('unavailable') }),
]);
export type ReleaseTransactionLogReadOutcome = z.infer<
  typeof ReleaseTransactionLogReadOutcomeSchema
>;

export type ReleaseReceiptContent = z.infer<typeof ReleaseReceiptContentSchema>;

export type ReleaseTransactionCursor = z.infer<typeof ReleaseTransactionCursorSchema>;

export type ReleaseTransactionPlannedStages = z.infer<
  typeof ReleaseTransactionPlannedStagesSchema
>;

export type ReleaseTransactionStage = z.infer<typeof ReleaseTransactionStageSchema>;

/** The gate-scope record written beside a release transaction while its gates run. */
export const RecordedGateScopeSchema = z.strictObject({
  unit: z.string().regex(/^devkit-run-[0-9a-f]{12}\.scope$/),
  manager: z.enum(['user', 'system']),
});
