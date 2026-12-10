import { z } from 'zod';

/** Canonical schema identifier for `diffReleaseExplain` / `devkit-release explain --diff --json`. */
export const RELEASE_EXPLAIN_DIFF_SCHEMA = 'release-explain-diff/v1';

export const ReleaseExplainDiffSectionSchema = z.enum([
  'identity',
  'roles',
  'components',
  'commands',
  'gates',
  'builds',
  'processes',
  'probes',
  'routes',
  'environment',
  'migrations',
  'trafficSwitching',
  'nodeFacts',
]);
export type ReleaseExplainDiffSection = z.infer<typeof ReleaseExplainDiffSectionSchema>;

export const ReleaseExplainDiffChangeSchema = z.strictObject({
  section: ReleaseExplainDiffSectionSchema,
  kind: z.enum(['added', 'removed', 'changed']),
  target: z.string().min(1),
  path: z.string().min(1),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
});
export type ReleaseExplainDiffChange = z.infer<typeof ReleaseExplainDiffChangeSchema>;

export const ReleaseExplainDiffSummarySchema = z.strictObject({
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type ReleaseExplainDiffSummary = z.infer<typeof ReleaseExplainDiffSummarySchema>;

const ReleaseExplainDiffEndpointSchema = z.strictObject({
  id: z.string().min(1),
  environment: z.string().min(1).nullable(),
  branch: z.string().min(1),
});

export const ReleaseExplainDiffSchema = z.strictObject({
  schema: z.literal(RELEASE_EXPLAIN_DIFF_SCHEMA),
  status: z.enum(['unchanged', 'changed']),
  before: ReleaseExplainDiffEndpointSchema,
  after: ReleaseExplainDiffEndpointSchema,
  summary: ReleaseExplainDiffSummarySchema,
  changes: z.array(ReleaseExplainDiffChangeSchema),
});
export type ReleaseExplainDiff = z.infer<typeof ReleaseExplainDiffSchema>;
