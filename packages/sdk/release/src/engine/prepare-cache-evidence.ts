import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

const PrepareCacheDecisionSchema = z.enum([
  'cold-miss',
  'skipped-below-threshold',
  'skipped-known-negative',
  'skipped-budget-exceeded',
  'restored',
  'restore-rejected',
  'published',
]);

const PrepareCacheOperationSchema = z.enum([
  'identity',
  'lookup',
  'validation',
  'integrity',
  'restore',
  'publication',
  'hash',
]);

const PrepareCacheOperationTimingSchema = z.object({
  id: PrepareCacheOperationSchema,
  durationMs: z.number().int().nonnegative(),
});

export const PrepareCacheEvidenceSchema = z.object({
  id: z.string().min(1),
  key: Sha256HexSchema,
  hit: z.boolean(),
  decision: PrepareCacheDecisionSchema,
  coldPreparationDurationMs: z.number().int().nonnegative().nullable(),
  knownCacheCostMs: z.number().int().nonnegative().nullable(),
  operations: z.array(PrepareCacheOperationTimingSchema),
});

export type PrepareCacheEvidence = z.infer<typeof PrepareCacheEvidenceSchema>;
export type PrepareCacheOperationTiming = z.infer<
  typeof PrepareCacheOperationTimingSchema
>;
