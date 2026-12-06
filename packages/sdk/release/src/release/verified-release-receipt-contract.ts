import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

export const VerifiedReleaseReceiptReadInputSchema = z.strictObject({
  cursor: z.string().regex(/^v1-[0-9]{20}$/),
  sha256: Sha256HexSchema,
  attemptId: z.uuid(),
  maxBytes: z.number().int().min(1_024).max(1_048_576).default(262_144),
});
export type VerifiedReleaseReceiptReadInput = z.input<
  typeof VerifiedReleaseReceiptReadInputSchema
>;

export const VerifiedReleaseReceiptReadResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    sha256: Sha256HexSchema,
    attemptId: z.uuid(),
    receiptSchemaVersion: z.literal(3),
    bytes: z.string(),
  }),
  z.strictObject({ status: z.literal('unknown-digest') }),
  z.strictObject({
    status: z.literal('expired-retention'),
    reason: z.literal('attempt-overwritten').optional(),
  }),
  z.strictObject({
    status: z.literal('oversized'),
    maxBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
  }),
  z.strictObject({
    status: z.literal('digest-mismatch'),
    expectedSha256: Sha256HexSchema,
    actualSha256: Sha256HexSchema,
  }),
  z.strictObject({ status: z.literal('corrupt-event') }),
  z.strictObject({ status: z.literal('invalid-receipt') }),
]);
export type VerifiedReleaseReceiptReadResult = z.infer<
  typeof VerifiedReleaseReceiptReadResultSchema
>;

export type VerifiedReleaseReceiptReader = (
  input: VerifiedReleaseReceiptReadInput,
) => Promise<VerifiedReleaseReceiptReadResult>;
