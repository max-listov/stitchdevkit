import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';

const NameSchema = z.string().min(1).max(256);
const CursorSchema = z.string().regex(/^ptp1_[0-9a-f]{64}_[0-9]{1,6}$/);
export const Pm2TemporaryProcessReadInputSchema = z
  .strictObject({
    identity: ReleaseObservationIdentitySchema,
    processNames: z.array(NameSchema).min(1).max(128),
    after: CursorSchema.nullable(),
    limit: z.number().int().min(1).max(100),
  })
  .refine(
    (input) => new Set(input.processNames).size === input.processNames.length,
    'temporary PM2 names must be unique',
  );
export type Pm2TemporaryProcessReadInput = z.infer<
  typeof Pm2TemporaryProcessReadInputSchema
>;

export const Pm2TemporaryProcessHistoryRecordSchema = z
  .strictObject({
    identity: ReleaseObservationIdentitySchema,
    logicalProcess: NameSchema,
    processName: NameSchema,
    sha: GitShaSchema,
    attemptId: z.uuid(),
    invocationId: z.uuid().nullable(),
    activationId: z.uuid().nullable(),
    registrationId: Sha256HexSchema.nullable(),
    registration: z
      .discriminatedUnion('source', [
        z.strictObject({
          source: z.literal('native-registration'),
          pmId: z.number().int().nonnegative(),
          createdAt: z.number().int().positive(),
        }),
        z.strictObject({
          source: z.literal('retained-evidence'),
          pmId: z.number().int().nonnegative(),
          registeredAt: UtcInstantSchema,
          proofDigest: Sha256HexSchema,
        }),
      ])
      .nullable(),
    state: z.enum(['planned', 'active', 'retired', 'unavailable', 'reconciled-absent']),
    observedAt: UtcInstantSchema,
    originalDeletion: z.enum(['observed-after-cleanup', 'not-established']),
    evidenceDigest: Sha256HexSchema,
  })
  .superRefine((record, context) => {
    if (
      (record.registration === null) !== (record.registrationId === null) ||
      (['active', 'retired', 'reconciled-absent'].includes(record.state) &&
        record.registration === null) ||
      (record.state === 'retired' &&
        (record.originalDeletion !== 'observed-after-cleanup' ||
          record.registration?.source !== 'native-registration')) ||
      (record.state !== 'retired' && record.originalDeletion !== 'not-established') ||
      (record.state === 'reconciled-absent' &&
        record.registration?.source !== 'retained-evidence')
    )
      context.addIssue({
        code: 'custom',
        message: 'temporary PM2 registration evidence differs',
      });
  });
export type Pm2TemporaryProcessHistoryRecord = z.infer<
  typeof Pm2TemporaryProcessHistoryRecordSchema
>;

export const Pm2TemporaryProcessPageSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('pm2-temporary-process-page/v1'),
    status: z.literal('ok'),
    revision: Sha256HexSchema,
    records: z.array(Pm2TemporaryProcessHistoryRecordSchema).max(100),
    /** Complete pagination of recorded evidence, never proof that unrecorded history was empty. */
    complete: z.boolean(),
    nextCursor: CursorSchema.nullable(),
  }),
  z.strictObject({
    schema: z.literal('pm2-temporary-process-page/v1'),
    status: z.literal('stale-cursor'),
  }),
  z.strictObject({
    schema: z.literal('pm2-temporary-process-page/v1'),
    status: z.literal('unavailable'),
    reason: z.enum([
      'unknown-deployment',
      'permanent-target',
      'history-unavailable',
      'history-corrupt',
      'history-incomplete',
      'history-conflicting',
      'limit-exceeded',
    ]),
  }),
]);
export type Pm2TemporaryProcessPage = z.infer<typeof Pm2TemporaryProcessPageSchema>;
