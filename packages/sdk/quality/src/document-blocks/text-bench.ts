import { z } from 'zod';
import {
  BenchImageSchema,
  BenchResourceCostSchema,
  BenchWorkspaceFileSchema,
} from './bench-primitives.ts';

/** One evaluated example inside a `base-benchmark` text benchmark block. */
export const TextBenchExampleSchema = z.object({
  task: z.string(),
  mode: z.string(),
  seconds: z.number().nonnegative().nullable(),
  outcome: z.string(),
  text: z.string(),
  prompt: z.string().optional(),
  checks: z.array(z.object({ label: z.string(), passed: z.boolean().nullable() })),
  artifact: BenchWorkspaceFileSchema.optional(),
  html: z.string().max(500_000).optional(),
  stats: z.array(z.object({ label: z.string(), value: z.string() })).default([]),
  image: BenchImageSchema.optional(),
});
export type TextBenchExample = z.output<typeof TextBenchExampleSchema>;

/** Per-mode aggregate counts and median duration for a text benchmark model. */
export const TextBenchModeStatsSchema = z.object({
  mode: z.string(),
  passed: z.number().int().nonnegative(),
  evaluated: z.number().int().nonnegative(),
  expected: z.number().int().positive(),
  medianSeconds: z.number().nonnegative().nullable(),
});
export type TextBenchModeStats = z.output<typeof TextBenchModeStatsSchema>;

/** Model entry inside a `base-benchmark` text benchmark block. */
export const TextBenchModelSchema = z.object({
  id: z.string(),
  resourceCost: BenchResourceCostSchema.optional(),
  name: z.string(),
  profile: z.string(),
  verdict: z.string(),
  passed: z.number().int().nonnegative(),
  evaluated: z.number().int().nonnegative(),
  planned: z.number().int().positive(),
  textModes: z.array(TextBenchModeStatsSchema).default([]),
  details: BenchWorkspaceFileSchema.optional(),
  examples: z.array(TextBenchExampleSchema),
});
export type TextBenchModel = z.output<typeof TextBenchModelSchema>;

/** Text model benchmark block (`base-benchmark`). */
export const TextBenchBlockSchema = z.object({
  title: z.string(),
  subtitle: z.string(),
  recordedAt: z.string(),
  models: z.array(TextBenchModelSchema).min(1),
});
export type TextBenchBlock = z.output<typeof TextBenchBlockSchema>;

/** Sidecar details file storing per-model examples outside the main Markdown block. */
export const TextBenchDetailsSchema = z.object({
  examples: z.array(TextBenchExampleSchema),
});
export type TextBenchDetails = z.output<typeof TextBenchDetailsSchema>;

/** Sidecar artifact file storing generated HTML and/or PNG preview for an attempt. */
export const BenchArtifactFileSchema = z.object({
  html: z.string().max(500_000).optional(),
  image: BenchImageSchema.optional(),
});
export type BenchArtifactFile = z.output<typeof BenchArtifactFileSchema>;
