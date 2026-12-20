import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  BenchAudioIdSchema,
  BenchGapSchema,
  BenchImageSchema,
  BenchKindSchema,
  BenchMeasurementSchema,
  BenchMediaSchema,
  BenchOutcomeSchema,
  BenchOutcomeWordsSchema,
  BenchReasoningEffortSchema,
  BenchResourceCostSchema,
  BenchReviewSchema,
  BenchSessionAddressSchema,
  BenchStageSchema,
  BenchSubjectSchema,
  BenchTagSchema,
  BenchValueSchema,
  BenchWorkspaceFileSchema,
  DEFAULT_BENCH_OUTCOME_WORDS,
} from './bench-primitives.ts';

const BenchValuesSchema = z.record(z.string(), BenchValueSchema).default({});

/** Evaluated model or system variant in `base-bench`. */
export const BenchVariantSchema = z.object({
  id: z.string().min(1).max(300),
  resourceCost: BenchResourceCostSchema.optional(),
  name: z.string().min(1).max(200),
  catalogId: z.string().max(300),
  publisher: z.string().max(120).nullable().default(null),
  provider: z.string().max(80).nullable().default(null),
  detail: z.string().max(300).nullable().default(null),
  description: z.string().max(2000).nullable().default(null),
  href: z.string().max(2000).nullable().default(null),
  iconUrl: z.string().max(2000).nullable().default(null),
  tags: z.array(BenchTagSchema).default([]),
  featured: z.boolean().default(false),
  retired: z.string().max(500).nullable().default(null),
  verdict: z.string().max(8000).nullable().default(null),
  values: BenchValuesSchema,
  review: BenchReviewSchema.nullable().default(null),
});
export type BenchVariant = z.output<typeof BenchVariantSchema>;

/** Task definition inside `base-bench`. */
export const BenchTaskSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  prompt: z.string().max(200_000).nullable().default(null),
});
export type BenchTask = z.output<typeof BenchTaskSchema>;

/** Invocation mode / method dimension inside `base-bench`. */
export const BenchWaySchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(120),
  short: z.string().min(1).max(40),
  description: z.string().max(4000).nullable().default(null),
});
export type BenchWay = z.output<typeof BenchWaySchema>;

/** Exact session provenance metadata for one benchmark attempt. */
export const BenchAttemptSessionSchema = z.strictObject({
  address: BenchSessionAddressSchema,
  runId: z.string().min(1).max(200),
  modelId: z.string().min(1).max(300),
  reasoningEffort: BenchReasoningEffortSchema.optional(),
  promptSha256: Sha256HexSchema,
});
export type BenchAttemptSession = z.output<typeof BenchAttemptSessionSchema>;

/** Single recorded benchmark attempt (variant x task x way x trial). */
export const BenchAttemptSchema = z.object({
  session: BenchAttemptSessionSchema.optional(),
  evaluation: BenchReviewSchema.nullable().optional(),
  id: z.string().min(1).max(400),
  variant: z.string().min(1).max(300),
  task: z.string().min(1).max(200),
  way: z.string().nullable().default(null),
  trial: z.number().int().positive().default(1),
  trialLabel: z.string().min(1).max(60).optional(),
  stage: BenchStageSchema.optional(),
  qualifier: z.string().max(300).nullable().default(null),
  outcome: BenchOutcomeSchema,
  seconds: z.number().nonnegative().nullable(),
  values: BenchValuesSchema,
  checks: z
    .array(z.object({ label: z.string().max(300), passed: z.boolean().nullable() }))
    .default([]),
  answer: z.string().max(500_000).nullable().default(null),
  review: z.string().max(8000).nullable().default(null),
  error: z.string().max(4000).nullable().default(null),
  facts: z
    .array(z.object({ label: z.string().max(120), value: z.string().max(4000) }))
    .default([]),
  prompt: z.string().max(200_000).nullable().default(null),
  audio: z
    .object({
      id: BenchAudioIdSchema,
      peaks: z.array(z.number()).max(2000).default([]),
      seconds: z.number().nonnegative().nullable(),
    })
    .nullable()
    .default(null),
  image: BenchImageSchema.nullable().default(null),
  media: BenchMediaSchema.optional(),
  artifact: BenchWorkspaceFileSchema.nullable().default(null),
});
export type BenchAttempt = z.output<typeof BenchAttemptSchema>;

/** Origin descriptor of a benchmark series. */
export const BenchSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('benchmark'),
    runId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,119}$/),
  }),
  z.object({
    kind: z.literal('voice-bench'),
    runId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('media-bench'),
    subject: z.enum(['image', 'video']),
    runId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('document'),
    repoKey: z.string().min(1),
    path: z.string().min(1),
    host: z.string().default(''),
  }),
]);
export type BenchSource = z.output<typeof BenchSourceSchema>;

/** Full benchmark series including source provenance and optional host work id. */
export const BenchSeriesSchema = z.object({
  id: z.string().min(1).max(4000),
  source: BenchSourceSchema,
  subject: BenchSubjectSchema,
  kind: BenchKindSchema.nullable().default(null),
  title: z.string().min(1).max(300),
  subtitle: z.string().max(4000).nullable().default(null),
  recordedAt: z.string().min(1).max(60),
  ways: z.array(BenchWaySchema).default([]),
  tasks: z.array(BenchTaskSchema),
  variants: z.array(BenchVariantSchema),
  attempts: z.array(BenchAttemptSchema),
  measurements: z.array(BenchMeasurementSchema).default([]),
  timing: z
    .object({
      label: z.string().min(1).max(60),
      hint: z.string().max(1000).nullable(),
    })
    .default({ label: 'time', hint: null }),
  outcomes: BenchOutcomeWordsSchema.default(DEFAULT_BENCH_OUTCOME_WORDS),
  review: z
    .object({
      scope: z.enum(['variant', 'attempt']).optional(),
      scale: z.number().int().min(2).max(10),
      editable: z.boolean(),
      placeholder: z.string().max(200).nullable().default(null),
    })
    .nullable()
    .default(null),
  gaps: z.array(BenchGapSchema).default([]),
  caveats: z.array(z.string().max(2000)).default([]),
  report: z.string().max(200_000).nullable().default(null),
  appendix: z
    .array(z.object({ title: z.string().max(200), markdown: z.string().max(200_000) }))
    .default([]),
  document: BenchWorkspaceFileSchema.nullable().default(null),
  workId: z.string().nullable().default(null),
});
export type BenchSeries = z.output<typeof BenchSeriesSchema>;
export type BenchSeriesInput = z.input<typeof BenchSeriesSchema>;

/** Document-embedded benchmark block (`base-bench`): series payload without host-added fields. */
export const BenchBlockSchema = BenchSeriesSchema.omit({
  id: true,
  source: true,
  document: true,
  workId: true,
});
export type BenchBlock = z.output<typeof BenchBlockSchema>;

/** Compact summary row for a benchmark index listing. */
export const BenchSeriesSummarySchema = z.object({
  id: z.string(),
  source: BenchSourceSchema,
  subject: BenchSubjectSchema,
  kind: BenchKindSchema.nullable(),
  title: z.string(),
  recordedAt: z.string(),
  variants: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  workId: z.string().nullable(),
  resourceCostComplete: z.boolean().optional(),
});
export type BenchSeriesSummary = z.output<typeof BenchSeriesSummarySchema>;

/** Benchmark catalog index listing readable series and named unreadable sources. */
export const BenchIndexSchema = z.object({
  series: z.array(BenchSeriesSummarySchema),
  unread: z.array(z.object({ source: z.string(), reason: z.string() })).default([]),
});
export type BenchIndex = z.output<typeof BenchIndexSchema>;

/** Compute a summary entry for one benchmark series. */
export function benchSummary(series: BenchSeries): BenchSeriesSummary {
  return {
    id: series.id,
    source: series.source,
    subject: series.subject,
    kind: series.kind,
    title: series.title,
    recordedAt: series.recordedAt,
    variants: series.variants.length,
    attempts: series.attempts.length,
    passed: series.attempts.filter((attempt) => attempt.outcome === 'passed').length,
    workId: series.workId,
    resourceCostComplete: series.variants.every(
      (variant) => variant.resourceCost !== undefined,
    ),
  };
}

/** Build the canonical series address from its source descriptor. */
export function benchSeriesId(source: BenchSource): string {
  if (source.kind === 'benchmark') return `run/${source.runId}`;
  if (source.kind === 'voice-bench') return `speech/${source.runId}`;
  if (source.kind === 'media-bench') return `${source.subject}/${source.runId}`;
  return `${source.repoKey}/${source.path}`;
}

/** Parse a canonical series address back into its source descriptor, or `null` if invalid. */
export function benchSourceOf(id: string): BenchSource | null {
  const parts = id.split('/').filter(Boolean);
  const [head, tail] = parts;
  if (
    parts.length === 2 &&
    head === 'run' &&
    tail !== undefined &&
    /^[a-z0-9][a-z0-9-]{0,119}$/.test(tail)
  ) {
    return { kind: 'benchmark', runId: tail };
  }
  if (parts.length === 2 && head === 'speech' && tail !== undefined) {
    return { kind: 'voice-bench', runId: tail };
  }
  if (
    parts.length === 2 &&
    (head === 'image' || head === 'video') &&
    tail !== undefined &&
    !tail.endsWith('.md')
  ) {
    return { kind: 'media-bench', subject: head, runId: tail };
  }
  if (
    parts.length >= 3 &&
    id.endsWith('.md') &&
    head !== undefined &&
    tail !== undefined
  ) {
    return {
      kind: 'document',
      repoKey: `${head}/${tail}`,
      path: parts.slice(2).join('/'),
      host: '',
    };
  }
  return null;
}

/** Parse a benchmark `recordedAt` timestamp (ISO or `YYYY-MM-DD HH:MM +HH:MM`) to epoch ms, or `0`. */
export function benchInstant(recordedAt: string): number {
  const stamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([+-]\d{2}:\d{2})$/.exec(
    recordedAt.trim(),
  );
  const parsed = Date.parse(stamp ? `${stamp[1]}T${stamp[2]}:00${stamp[3]}` : recordedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}
