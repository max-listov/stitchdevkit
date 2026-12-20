import { z } from 'zod';

/** Measured numeric resource value, or an explicit unavailable reason. */
export const BenchCostValueSchema = z.union([
  z.number().nonnegative(),
  z.strictObject({ missing: z.string().trim().min(1).max(500) }),
]);
export type BenchCostValue = z.output<typeof BenchCostValueSchema>;

/** Complete resource cost snapshot recorded for a benchmark variant. */
export const BenchResourceCostSchema = z.strictObject({
  scope: z.string().trim().min(1).max(1000),
  weightsBytes: BenchCostValueSchema,
  peakRssBytes: BenchCostValueSchema,
  rssAfterBytes: BenchCostValueSchema,
  cpuPercent: BenchCostValueSchema,
  gpuPercent: BenchCostValueSchema,
  rtf: BenchCostValueSchema,
  secondsPerAttempt: BenchCostValueSchema,
  usd: BenchCostValueSchema,
});
export type BenchResourceCost = z.output<typeof BenchResourceCostSchema>;

/** Ordered reasoning effort levels recorded on benchmark execution sessions. */
export const BENCH_REASONING_EFFORTS: readonly [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** Reasoning effort identifier. */
export const BenchReasoningEffortSchema = z.enum(BENCH_REASONING_EFFORTS);
export type BenchReasoningEffort = z.output<typeof BenchReasoningEffortSchema>;

/** Execution session address in `host:session` form. */
export const BenchSessionAddressSchema = z
  .string()
  .trim()
  .min(3)
  .max(240)
  .regex(/^[^:\r\n]+:[^\r\n]+$/, 'Expected host:session address');
export type BenchSessionAddress = z.output<typeof BenchSessionAddressSchema>;

/** Repository-relative artifact or details file reference. */
export const BenchWorkspaceFileSchema = z.object({
  repoKey: z.string().min(1),
  host: z.string(),
  path: z.string().min(1),
});
export type BenchWorkspaceFile = z.output<typeof BenchWorkspaceFileSchema>;

/** Inline base64-encoded PNG image preview. */
export const BenchImageSchema = z.object({
  src: z
    .string()
    .max(4_000_000)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type BenchImage = z.output<typeof BenchImageSchema>;

/** Modality domain of a benchmark series. */
export const BenchSubjectSchema = z.enum(['text', 'speech', 'image', 'video']);
export type BenchSubject = z.output<typeof BenchSubjectSchema>;

/** Display and formatting kind for a declared benchmark measurement. */
export const BenchMeasurementKindSchema = z.enum([
  'duration',
  'money',
  'ratio',
  'megabytes',
  'number',
  'share',
  'text',
]);
export type BenchMeasurementKind = z.output<typeof BenchMeasurementKindSchema>;

/** Declared measurement column for attempts or variants in `base-bench`. */
export const BenchMeasurementSchema = z.object({
  aggregate: z.enum(['sum', 'none']).optional(),
  key: z.string().min(1).max(80),
  label: z.string().min(1).max(80),
  kind: BenchMeasurementKindSchema,
  scope: z.enum(['attempt', 'variant']),
  unit: z.string().max(20).nullable().default(null),
  better: z.enum(['lower', 'higher']).nullable().default(null),
  hint: z.string().max(1000).nullable().default(null),
  way: z.string().nullable().default(null),
});
export type BenchMeasurement = z.output<typeof BenchMeasurementSchema>;

/** Pass/evaluated/expected fraction measurement. */
export const BenchShareSchema = z.object({
  passed: z.number().int().nonnegative(),
  evaluated: z.number().int().nonnegative(),
  expected: z.number().int().nonnegative(),
});
export type BenchShare = z.output<typeof BenchShareSchema>;

/** Numeric measurement with optional cell note and tooltip hint. */
export const BenchDetailedValueSchema = z.object({
  value: z.number(),
  note: z.string().max(200).nullable().default(null),
  hint: z.string().max(2000).nullable().default(null),
});
export type BenchDetailedValue = z.output<typeof BenchDetailedValueSchema>;

/** Explicit unmeasured value carrying the reason why it was not measured. */
export const BenchMissingSchema = z.object({
  missing: z.string().min(1).max(500),
});
export type BenchMissing = z.output<typeof BenchMissingSchema>;

/** Union of all valid measurement cell values. */
export const BenchValueSchema = z.union([
  z.number(),
  z.string(),
  BenchShareSchema,
  BenchDetailedValueSchema,
  BenchMissingSchema,
]);
export type BenchValue = z.output<typeof BenchValueSchema>;

/** Tag pill attached to a benchmark variant. */
export const BenchTagSchema = z.object({
  label: z.string().min(1).max(60),
  tone: z.enum(['success', 'warning', 'default']).default('default'),
  hint: z.string().max(2000).nullable().default(null),
});
export type BenchTag = z.output<typeof BenchTagSchema>;

/** Human rating and comment for a variant or attempt. */
export const BenchReviewSchema = z.object({
  rating: z.number().int().min(1).max(10),
  comment: z.string().max(2000),
  updatedAt: z.string(),
});
export type BenchReview = z.output<typeof BenchReviewSchema>;

/** Outcome status of one benchmark attempt. */
export const BenchOutcomeSchema = z.enum(['passed', 'failed', 'skipped', 'unknown']);
export type BenchOutcome = z.output<typeof BenchOutcomeSchema>;

/** 24-hex opaque audio asset identifier. */
export const BenchAudioIdSchema = z.string().regex(/^[0-9a-f]{24}$/);
export type BenchAudioId = z.output<typeof BenchAudioIdSchema>;

/** 24-hex opaque image/video media asset identifier. */
export const BenchMediaIdSchema = z.string().regex(/^[0-9a-f]{24}$/);
export type BenchMediaId = z.output<typeof BenchMediaIdSchema>;

/** Source or reference input attached to a media benchmark attempt. */
export const BenchMediaInputSchema = z.object({
  role: z.enum(['source', 'reference']),
  label: z.string().min(1).max(120),
  id: BenchMediaIdSchema,
});
export type BenchMediaInput = z.output<typeof BenchMediaInputSchema>;

/** Image or video artifact produced by a benchmark attempt. */
export const BenchMediaSchema = z.object({
  id: BenchMediaIdSchema,
  kind: z.enum(['image', 'video']),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  seconds: z.number().nonnegative().nullable(),
  poster: BenchMediaIdSchema.nullable(),
  inputs: z.array(BenchMediaInputSchema).max(8),
});
export type BenchMedia = z.output<typeof BenchMediaSchema>;

/** Live execution stage for an in-flight benchmark attempt. */
export const BenchStageSchema = z.enum(['queued', 'downloading', 'running']);
export type BenchStage = z.output<typeof BenchStageSchema>;

/** Localized display labels for the four benchmark attempt outcomes. */
export const BenchOutcomeWordsSchema = z.object({
  passed: z.string().min(1).max(60),
  failed: z.string().min(1).max(60),
  skipped: z.string().min(1).max(60),
  unknown: z.string().min(1).max(60),
});
export type BenchOutcomeWords = z.output<typeof BenchOutcomeWordsSchema>;

/** Default English outcome labels for `base-bench`. */
export const DEFAULT_BENCH_OUTCOME_WORDS: BenchOutcomeWords = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  unknown: 'not measured',
};

/** Optional benchmark kind identifier and human label. */
export const BenchKindSchema = z.object({
  id: z.string().min(1).max(60),
  label: z.string().min(1).max(60),
});
export type BenchKind = z.output<typeof BenchKindSchema>;

/** Named coverage gap explaining why a variant/task combination was not measured. */
export const BenchGapSchema = z.object({
  variant: z.string().nullable().default(null),
  task: z.string().nullable().default(null),
  reason: z.string().min(1).max(2000),
  retryWhen: z.string().min(1).max(2000).optional(),
  evidence: z.string().min(1).max(500).optional(),
});
export type BenchGap = z.output<typeof BenchGapSchema>;
