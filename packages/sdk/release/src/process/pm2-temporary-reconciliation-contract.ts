import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { Pm2TemporaryProcessHistoryRecordSchema } from '../node/read/pm2-temporary-contract.ts';

export const Pm2TemporaryAttemptReferenceSchema = z.strictObject({
  sha: GitShaSchema,
  attemptId: z.uuid(),
  sha256: Sha256HexSchema,
});
export const Pm2TemporaryReconciliationRequestSchema = z.strictObject({
  requestId: z.uuid(),
  identity: ReleaseObservationIdentitySchema,
  servingSha: GitShaSchema,
  attempts: z.array(Pm2TemporaryAttemptReferenceSchema).min(1).max(128),
  processNames: z.array(z.string().min(1).max(256)).min(1).max(128),
});
export type Pm2TemporaryReconciliationRequest = z.infer<
  typeof Pm2TemporaryReconciliationRequestSchema
>;

/** Product-owned evidence binds its creator's exact names to original attempt/registration. */
export const Pm2TemporaryHistoricalProofSchema = z.strictObject({
  status: z.literal('verified'),
  coverage: z.literal('complete-for-requested-registrations'),
  evidenceDigests: z.array(Sha256HexSchema).min(1).max(32),
  registrations: z
    .array(
      z.strictObject({
        logicalProcess: z.string().min(1).max(256),
        processName: z.string().min(1).max(256),
        attemptId: z.uuid(),
        pmId: z.number().int().nonnegative(),
        registeredAt: UtcInstantSchema,
        proofDigest: Sha256HexSchema,
      }),
    )
    .min(1)
    .max(256),
});
export type Pm2TemporaryHistoricalProof = z.infer<
  typeof Pm2TemporaryHistoricalProofSchema
>;
export const Pm2TemporaryHistoricalVerificationSchema = z.discriminatedUnion('status', [
  Pm2TemporaryHistoricalProofSchema,
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum(['source-unavailable', 'history-incomplete', 'history-conflicting']),
  }),
]);
export type Pm2TemporaryHistoricalVerification = z.infer<
  typeof Pm2TemporaryHistoricalVerificationSchema
>;

export const Pm2TemporaryReconciliationReceiptSchema = z.strictObject({
  schema: z.literal('pm2-temporary-process-reconciliation/v1'),
  requestId: z.uuid(),
  identity: ReleaseObservationIdentitySchema,
  request: Pm2TemporaryReconciliationRequestSchema,
  attempts: z.array(Pm2TemporaryAttemptReferenceSchema).min(1).max(128),
  proof: Pm2TemporaryHistoricalProofSchema,
  absence: z.strictObject({
    managerDigest: Sha256HexSchema,
    socketInode: z.string().regex(/^[0-9]+$/),
    processNames: z.array(z.string().min(1).max(256)).min(1).max(128),
  }),
  proofDigest: Sha256HexSchema,
  reconciledAt: UtcInstantSchema,
  records: z.array(Pm2TemporaryProcessHistoryRecordSchema).min(1).max(256),
});
export type Pm2TemporaryReconciliationReceipt = z.infer<
  typeof Pm2TemporaryReconciliationReceiptSchema
>;
