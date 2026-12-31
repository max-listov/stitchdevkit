import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { DevStandIdSchema } from './contract.ts';

/** Default idle retention age for what Next.js left in a stopped dev stand (24 h). */
export const DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS = 24 * 3_600_000;

/** Prefix used for atomic in-place staging before deleting a Next.js dev cache directory. */
export const DEV_STAND_NEXT_CACHE_REMOVING_PREFIX = '.devkit-next-cache-removing-';

export const DevStandNextCacheIdentitySchema = z.strictObject({
  dev: z.number(),
  ino: z.number(),
});
export type DevStandNextCacheIdentity = z.infer<typeof DevStandNextCacheIdentitySchema>;

export const DevStandNextCacheKindSchema = z.enum([
  'next-dev',
  'next-diagnostics',
  'next-build',
  'interrupted-removal',
]);
export type DevStandNextCacheKind = z.infer<typeof DevStandNextCacheKindSchema>;

export const DevStandNextCacheEntryRefusalSchema = z.enum([
  'symlink',
  'not-a-directory',
  'cross-filesystem',
  'unreadable',
  'stand-running',
  'stand-awake',
  'needed-to-start',
  'stand-status-unknown',
  'memory-paused',
  'active-run',
  'activity-unavailable',
  'live',
  'liveness-unmeasurable',
  'occupied',
  'pinned',
]);
export type DevStandNextCacheEntryRefusal = z.infer<
  typeof DevStandNextCacheEntryRefusalSchema
>;

export const DevStandNextCachePlanEntrySchema = z.strictObject({
  standId: DevStandIdSchema,
  projectId: z.string().min(1).max(128),
  projectRoot: AbsolutePathSchema,
  relativePath: z.string().min(1).max(1_024),
  kind: DevStandNextCacheKindSchema,
  identity: DevStandNextCacheIdentitySchema,
  /** The latest write anywhere in the directory, to nanosecond precision; verified strictly at apply. */
  lastUsedAt: UtcInstantSchema.nullable(),
  bytes: z.number().int().nonnegative(),
  verdict: z.enum(['expired', 'fresh', 'refused']),
  reason: DevStandNextCacheEntryRefusalSchema.nullable(),
});
export type DevStandNextCachePlanEntry = z.infer<typeof DevStandNextCachePlanEntrySchema>;

const DevStandNextCachePlanBodySchema = z.strictObject({
  schema: z.literal('dev-stand-next-cache-plan/v1'),
  plannedAt: UtcInstantSchema,
  maxAgeMs: z.number().int().nonnegative(),
  entries: z.array(DevStandNextCachePlanEntrySchema),
});

export const DevStandNextCachePlanSchema = DevStandNextCachePlanBodySchema.extend({
  /** Canonical digest of all plan fields except `planId`: apply refuses any altered plan. */
  planId: Sha256HexSchema,
});
export type DevStandNextCachePlan = z.infer<typeof DevStandNextCachePlanSchema>;

export const DevStandNextCacheApplyRefusalSchema = z.enum([
  ...DevStandNextCacheEntryRefusalSchema.options,
  'stand-changed',
  'identity-changed',
  'changed-after-plan',
]);
export type DevStandNextCacheApplyRefusal = z.infer<
  typeof DevStandNextCacheApplyRefusalSchema
>;

export const DevStandNextCacheReceiptEntrySchema = z.strictObject({
  standId: DevStandIdSchema,
  projectId: z.string().min(1).max(128),
  relativePath: z.string().min(1).max(1_024),
  kind: DevStandNextCacheKindSchema,
  outcome: z.enum(['removed', 'kept', 'refused', 'gone']),
  reason: DevStandNextCacheApplyRefusalSchema.nullable(),
  bytes: z.number().int().nonnegative(),
});
export type DevStandNextCacheReceiptEntry = z.infer<
  typeof DevStandNextCacheReceiptEntrySchema
>;

export const DevStandNextCacheReceiptSchema = z.strictObject({
  schema: z.literal('dev-stand-next-cache-receipt/v1'),
  planId: Sha256HexSchema,
  appliedAt: UtcInstantSchema,
  entries: z.array(DevStandNextCacheReceiptEntrySchema),
  removedBytes: z.number().int().nonnegative(),
});
export type DevStandNextCacheReceipt = z.infer<typeof DevStandNextCacheReceiptSchema>;

/** Thrown when a plan cannot be applied: invalid schema, tampered digest, or invalid policy. */
export class DevStandNextCachePlanRefused extends Error {
  constructor(readonly reason: string) {
    super(`dev-stand-next-cache-plan-refused: ${reason}`);
    this.name = 'DevStandNextCachePlanRefused';
  }
}
