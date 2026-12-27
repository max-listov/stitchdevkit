import { z } from 'zod';
import { Sha256HexSchema } from '../../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../../contract/observation.ts';
import { ObservationRecoveryCountsSchema } from './observation-cutover-recovery-contract.ts';

export const ObservationRetiredSourceRecoveryRequestSchema = z.strictObject({
  sourceIdentity: ReleaseObservationIdentitySchema,
  targetIdentity: ReleaseObservationIdentitySchema,
});
export type ObservationRetiredSourceRecoveryRequest = z.infer<
  typeof ObservationRetiredSourceRecoveryRequestSchema
>;

export const ObservationRetiredSourceRecoveryExecuteRequestSchema =
  ObservationRetiredSourceRecoveryRequestSchema.extend({
    requestId: z.uuid(),
    expectedPreviewDigest: Sha256HexSchema,
  }).strict();
export type ObservationRetiredSourceRecoveryExecuteRequest = z.infer<
  typeof ObservationRetiredSourceRecoveryExecuteRequestSchema
>;

const RefusalSchema = z.strictObject({
  status: z.literal('refused'),
  reason: z.enum([
    'same-identity',
    'target-not-in-catalog',
    'source-still-in-catalog',
    'source-not-retired',
    'retirement-invalid',
    'source-checkpoint-missing',
    'target-checkpoint-behind',
    'history-unproven',
    'source-record-invalid',
    'source-evidence-conflict',
    'state-newer-than-reader',
  ]),
});
export type ObservationRetiredSourceRecoveryRefusal = z.infer<typeof RefusalSchema>;

export const ObservationRetiredSourceRecoveryPreviewSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ready'),
      sourceIdentity: ReleaseObservationIdentitySchema,
      targetIdentity: ReleaseObservationIdentitySchema,
      retirementReceiptDigest: Sha256HexSchema,
      digest: Sha256HexSchema,
      counts: ObservationRecoveryCountsSchema,
      throughCursor: z
        .string()
        .regex(/^v1-[0-9]{20}$/)
        .nullable(),
      changes: z.boolean(),
    }),
    RefusalSchema,
  ],
);
export type ObservationRetiredSourceRecoveryPreview = z.infer<
  typeof ObservationRetiredSourceRecoveryPreviewSchema
>;

export const ObservationRetiredSourceRecoveryResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.enum(['recovered', 'unchanged']),
      requestId: z.uuid(),
      counts: ObservationRecoveryCountsSchema,
    }),
    z.strictObject({ status: z.literal('stale-preview') }),
    RefusalSchema,
  ],
);
export type ObservationRetiredSourceRecoveryResult = z.infer<
  typeof ObservationRetiredSourceRecoveryResultSchema
>;
