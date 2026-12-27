import { z } from 'zod';
import { Sha256HexSchema } from '../../../../../src/wire-primitives.ts';

export const ObservationCutoverRecoveryRequestSchema = z.strictObject({
  receiptId: z.uuid(),
});
export type ObservationCutoverRecoveryRequest = z.infer<
  typeof ObservationCutoverRecoveryRequestSchema
>;
export const ObservationCutoverRecoveryExecuteRequestSchema =
  ObservationCutoverRecoveryRequestSchema.extend({
    expectedPreviewDigest: Sha256HexSchema,
  }).strict();
export type ObservationCutoverRecoveryExecuteRequest = z.infer<
  typeof ObservationCutoverRecoveryExecuteRequestSchema
>;

export const ObservationRecoveryCountsSchema = z.strictObject({
  retainedControls: z.number().int().nonnegative(),
  retainedEvents: z.number().int().nonnegative(),
  repairedControls: z.number().int().nonnegative(),
  deduplicatedControls: z.number().int().nonnegative(),
  reboundEvents: z.number().int().nonnegative(),
});
export type ObservationRecoveryCounts = z.infer<typeof ObservationRecoveryCountsSchema>;
const RefusalSchema = z.strictObject({
  status: z.literal('refused'),
  reason: z.enum([
    'receipt-unavailable',
    'receipt-invalid',
    'receipt-not-current',
    'source-checkpoint-missing',
    'history-unproven',
    'source-record-invalid',
    'state-newer-than-reader',
  ]),
});
export type ObservationCutoverRecoveryRefusal = z.infer<typeof RefusalSchema>;
export const ObservationCutoverRecoveryPreviewSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ready'),
    receiptId: z.uuid(),
    digest: Sha256HexSchema,
    counts: ObservationRecoveryCountsSchema,
    throughCursor: z
      .string()
      .regex(/^v1-[0-9]{20}$/)
      .nullable(),
    changes: z.boolean(),
  }),
  RefusalSchema,
]);
export type ObservationCutoverRecoveryPreview = z.infer<
  typeof ObservationCutoverRecoveryPreviewSchema
>;
export const ObservationCutoverRecoveryResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['recovered', 'unchanged']),
    receiptId: z.uuid(),
    counts: ObservationRecoveryCountsSchema,
  }),
  z.strictObject({ status: z.literal('stale-preview') }),
  RefusalSchema,
]);
export type ObservationCutoverRecoveryResult = z.infer<
  typeof ObservationCutoverRecoveryResultSchema
>;
