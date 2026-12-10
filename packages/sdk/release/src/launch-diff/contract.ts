import { z } from 'zod';

/** Schema identifier for machine-readable `devkit-release launch-diff --json` reports. */
export const LAUNCH_DIFF_REPORT_SCHEMA = 'launch-diff-report/v1';

/**
 * Distinct exit codes for the three outcomes of `launch-diff`:
 *
 * - `0` (`unchanged`): live process launch matches the release declaration.
 * - `2` (`changed`): one or more launch fields, or the process set itself, will change.
 * - `3` (`unknown`): the node could not be reached or at least one process definition could not
 *   be read; never folded into `unchanged` or `changed`.
 */
export const LAUNCH_DIFF_EXIT_CODES: {
  readonly unchanged: 0;
  readonly changed: 2;
  readonly unknown: 3;
} = {
  unchanged: 0,
  changed: 2,
  unknown: 3,
};

export const LaunchSourceKindSchema = z.enum(['systemd', 'legacy-dump', 'declaration']);
export type LaunchSourceKind = z.infer<typeof LaunchSourceKindSchema>;

export const LaunchRestartPolicySchema = z.strictObject({
  restart: z.string().min(1).nullable(),
  restartDelayMs: z.number().int().nonnegative().nullable(),
  restartSteps: z.number().int().nonnegative().nullable(),
  restartMaxDelayMs: z.number().int().nonnegative().nullable(),
  startLimitIntervalMs: z.number().int().nonnegative().nullable(),
  startLimitBurst: z.number().int().nonnegative().nullable(),
});
export type LaunchRestartPolicy = z.infer<typeof LaunchRestartPolicySchema>;

export const LaunchLogsSchema = z.strictObject({
  mode: z.enum(['file', 'journal', 'mixed', 'unknown']),
  out: z.string().nullable(),
  error: z.string().nullable(),
  combined: z.string().nullable(),
  namespace: z.string().nullable(),
});
export type LaunchLogs = z.infer<typeof LaunchLogsSchema>;

/**
 * Normalized launch specification of one process, comparable across a live systemd unit,
 * a legacy process-manager JSON snapshot, and a release declaration.
 *
 * `staticEnvironment` holds only declared static key-value pairs; `environmentFile` holds
 * only a path and never the contents of any node environment file.
 */
export const LaunchDefinitionSchema = z.strictObject({
  processName: z.string().min(1),
  unit: z.string().min(1).nullable(),
  source: LaunchSourceKindSchema,
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1),
  stopTimeoutMs: z.number().int().nonnegative().nullable(),
  maxMemoryBytes: z.number().int().nonnegative().nullable(),
  restartPolicy: LaunchRestartPolicySchema,
  logs: LaunchLogsSchema,
  staticEnvironment: z.record(z.string().min(1), z.string()),
  environmentFile: z.string().min(1).nullable(),
});
export type LaunchDefinition = z.infer<typeof LaunchDefinitionSchema>;

/** Explains how a field in a legacy process snapshot maps onto a systemd directive. */
export const LaunchSemanticMappingSchema = z.strictObject({
  legacyField: z.string().min(1),
  systemdField: z.string().min(1),
});
export type LaunchSemanticMapping = z.infer<typeof LaunchSemanticMappingSchema>;

const LaunchDiffScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const LaunchDiffValueSchema = z.union([
  LaunchDiffScalarSchema,
  z.array(z.string()),
  z.record(z.string(), LaunchDiffScalarSchema),
]);
export type LaunchDiffValue = z.infer<typeof LaunchDiffValueSchema>;

export const LaunchFieldDiffSchema = z.strictObject({
  field: z.string().min(1),
  live: LaunchDiffValueSchema,
  desired: LaunchDiffValueSchema,
  semanticMapping: LaunchSemanticMappingSchema.optional(),
});
export type LaunchFieldDiff = z.infer<typeof LaunchFieldDiffSchema>;

export const LaunchProcessOutcomeSchema = z.enum([
  'unchanged',
  'changed',
  'added',
  'removed',
  'unknown',
]);
export type LaunchProcessOutcome = z.infer<typeof LaunchProcessOutcomeSchema>;

export const LaunchProcessDiffSchema = z.strictObject({
  processName: z.string().min(1),
  unit: z.string().min(1).nullable(),
  outcome: LaunchProcessOutcomeSchema,
  diffs: z.array(LaunchFieldDiffSchema),
  reason: z.string().min(1).optional(),
});
export type LaunchProcessDiff = z.infer<typeof LaunchProcessDiffSchema>;

export const LaunchDiffOutcomeSchema = z.enum(['unchanged', 'changed', 'unknown']);
export type LaunchDiffOutcome = z.infer<typeof LaunchDiffOutcomeSchema>;

export const LaunchDiffReportSchema = z.strictObject({
  schema: z.literal(LAUNCH_DIFF_REPORT_SCHEMA),
  projectId: z.string().min(1),
  environment: z.string().min(1).nullable(),
  source: z.enum(['systemd-local', 'systemd-ssh', 'legacy-dump']),
  target: z.string().min(1),
  outcome: LaunchDiffOutcomeSchema,
  exitCode: z.union([
    z.literal(LAUNCH_DIFF_EXIT_CODES.unchanged),
    z.literal(LAUNCH_DIFF_EXIT_CODES.changed),
    z.literal(LAUNCH_DIFF_EXIT_CODES.unknown),
  ]),
  processes: z.array(LaunchProcessDiffSchema),
  reason: z.string().min(1).optional(),
});
export type LaunchDiffReport = z.infer<typeof LaunchDiffReportSchema>;
