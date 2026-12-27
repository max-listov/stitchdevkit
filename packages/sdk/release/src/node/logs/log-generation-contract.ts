import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';

const LogIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);

const RetainedLogGenerationSchema = z.strictObject({
  id: LogIdSchema,
  ordinal: z.number().int().nonnegative(),
  file: z.string().startsWith('/'),
  compression: z.enum(['raw', 'gzip']),
  device: z.number().int().nonnegative(),
  inode: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  prefixBytes: z.number().int().min(0).max(4096),
  prefixDigest: Sha256HexSchema,
  sealed: z.boolean(),
  contentDigest: Sha256HexSchema.optional(),
});
export type RetainedLogGeneration = z.infer<typeof RetainedLogGenerationSchema>;

export const OwnedLogGenerationStateSchema = z.strictObject({
  schema: z.literal('owned-log-generations/v1'),
  sourceId: z.string(),
  configDigest: Sha256HexSchema,
  writerRevision: z.string(),
  startedAt: UtcInstantSchema,
  capturedAt: UtcInstantSchema,
  retiredBefore: UtcInstantSchema.nullable(),
  revision: z.number().int().nonnegative(),
  generations: z.array(RetainedLogGenerationSchema).min(1).max(1024),
  pending: z
    .strictObject({
      action: z.enum(['rotate', 'evict']),
      from: z.string(),
      to: z.string().nullable(),
      recordedAt: UtcInstantSchema,
    })
    .nullable(),
});
export type OwnedLogGenerationState = z.infer<typeof OwnedLogGenerationStateSchema>;
