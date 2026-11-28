import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { Pm2TemporaryProcessReadInputSchema } from './pm2-temporary-contract.ts';

const NodeIdentityLineageCursorSchema = z
  .string()
  .regex(/^nil1_[0-9a-f]{64}_[0-9]{1,5}$/);
export const NodeIdentityLineageReadInputSchema = z.strictObject({
  after: NodeIdentityLineageCursorSchema.nullable(),
  limit: z.number().int().min(1).max(100),
});
export type NodeIdentityLineageReadInput = z.infer<
  typeof NodeIdentityLineageReadInputSchema
>;
export const NodeTargetsReadInputSchema = z.strictObject({
  lineage: NodeIdentityLineageReadInputSchema.optional(),
  temporaryProcesses: Pm2TemporaryProcessReadInputSchema.optional(),
});
export type NodeTargetsReadInput = z.infer<typeof NodeTargetsReadInputSchema>;

const NodeIdentityTransitionSchema = z.strictObject({
  receiptId: z.uuid(),
  receiptDigest: Sha256HexSchema,
  sourceIdentity: ReleaseObservationIdentitySchema,
  targetIdentity: ReleaseObservationIdentitySchema,
  currentIdentity: ReleaseObservationIdentitySchema,
  committedAt: UtcInstantSchema,
  catalogRevision: z.number().int().positive(),
});

const BaseSchema = z.object({ schema: z.literal('node-identity-lineage-page/v1') });
export const NodeIdentityLineagePageSchema = z.discriminatedUnion('status', [
  BaseSchema.extend({
    status: z.literal('ok'),
    revision: Sha256HexSchema,
    catalogRevision: z.number().int().nonnegative(),
    records: z.array(NodeIdentityTransitionSchema).max(100),
    complete: z.boolean(),
    nextCursor: NodeIdentityLineageCursorSchema.nullable(),
  }).strict(),
  BaseSchema.extend({ status: z.literal('stale-cursor') }).strict(),
  BaseSchema.extend({
    status: z.literal('unavailable'),
    reason: z.enum(['ambiguous-lineage', 'evidence-unavailable', 'limit-exceeded']),
  }).strict(),
]);
export type NodeIdentityLineagePage = z.infer<typeof NodeIdentityLineagePageSchema>;
