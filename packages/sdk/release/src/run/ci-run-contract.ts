import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** Short cache TTL for in-flight (`queued` / `in_progress`) GitHub Actions runs. */
export const CI_RUN_ACTIVE_CACHE_TTL_MS = 15_000;

/** Long cache TTL for completed GitHub Actions runs. */
export const CI_RUN_COMPLETED_CACHE_TTL_MS = 24 * 60 * 60_000;

/** Lifecycle state of a GitHub Actions workflow run. */
export const CiRunStatusSchema = z.enum(['queued', 'in_progress', 'completed']);
export type CiRunStatus = z.infer<typeof CiRunStatusSchema>;

/** Terminal verdict of a completed GitHub Actions workflow run. */
export const CiRunConclusionSchema = z.enum([
  'success',
  'failure',
  'cancelled',
  'skipped',
  'neutral',
  'timed_out',
]);
export type CiRunConclusion = z.infer<typeof CiRunConclusionSchema>;

/** Where a `readCiRun` snapshot came from. */
export const CiRunObservationSourceSchema = z.enum(['live-wait', 'cache', 'github']);
export type CiRunObservationSource = z.infer<typeof CiRunObservationSourceSchema>;

/** Typed reason why a CI run could not be read. */
export const CiRunUnavailableReasonSchema = z.enum([
  'invalid-input',
  'repository-unresolved',
  'not-found',
  'gh-unavailable',
  'payload-invalid',
]);
export type CiRunUnavailableReason = z.infer<typeof CiRunUnavailableReasonSchema>;

/**
 * Compact summary of one GitHub Actions workflow run, live or historical.
 * Uses `z.object` (additive-tolerant) so `N-1` browser and wire clients ignore newer optional fields.
 */
export const CiRunSummarySchema = z.object({
  runId: z.int().positive(),
  repository: z.string().min(1),
  workflow: z.string().min(1),
  branch: z.string().min(1).nullable(),
  sha: z.string().min(1).nullable(),
  status: CiRunStatusSchema,
  conclusion: CiRunConclusionSchema.nullable(),
  /** `null` when job-level data was unavailable rather than measured as zero. */
  doneJobs: z.int().nonnegative().nullable(),
  totalJobs: z.int().nonnegative().nullable(),
  /** First failed job name, else first running job name, else `null`. */
  currentOrFailedJob: z.string().min(1).nullable(),
  startedAt: UtcInstantSchema.nullable(),
  updatedAt: UtcInstantSchema.nullable(),
  durationMs: z.int().nonnegative().nullable(),
  url: z.url(),
  /** Correlated DevKit release or publication id when one matches this run's commit. */
  releaseId: z.string().min(1).optional(),
});
export type CiRunSummary = z.infer<typeof CiRunSummarySchema>;

/**
 * Result of reading one GitHub Actions CI run by `runId`.
 * Uses `z.object` on both variants for `N-1` client additive tolerance across wire upgrades.
 */
export const NodeCiRunSnapshotSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    source: CiRunObservationSourceSchema,
    run: CiRunSummarySchema,
  }),
  z.object({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: CiRunUnavailableReasonSchema,
    detail: z.string().min(1),
  }),
]);
export type NodeCiRunSnapshot = z.infer<typeof NodeCiRunSnapshotSchema>;
