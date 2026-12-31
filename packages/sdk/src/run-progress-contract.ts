import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { type Actor, ActorSchema, StrictActorSchema } from './actor.ts';
import { canonicalDigest } from './canonical-json.ts';
import { NodeRunFailureSchema } from './run-failure-contract.ts';
import { RUN_PROGRESS_KINDS } from './run-progress-kinds.ts';
import { Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

/**
 * Shared contract for live progress of a named run on a node (`run-progress/v1`).
 *
 * Executors (quality check, gate runner, consumer verify, release) publish the ordered plan of
 * steps (grouped into waves when steps overlap), the active step, start times, finished step
 * outcomes and the final verdict beside the node's run registry. The last successful step
 * durations of the same project and plan travel alongside the run so an observer can estimate
 * remaining time from measured work rather than raw step counts.
 */

export const RUN_PROGRESS_SCHEMA = 'run-progress/v1';
export const RUN_PROGRESS_ACTOR_SCHEMA = 'run-progress-actor/v1';
export const RUN_PROGRESS_HISTORY_SCHEMA = 'run-progress-history/v1';

/** How long a finished run's verdict remains readable after the executor exits. */
export const RUN_PROGRESS_RETENTION_MS = 15 * 60_000;

/** Environment variable carrying the node progress directory and run lineage to executors. */
export const RUN_PROGRESS_ENVIRONMENT = 'DEVKIT_RUN_PROGRESS';

/** Separate environment variable carrying the already-resolved actor for O(1) progress propagation without breaking older `DEVKIT_RUN_PROGRESS` parsers. */
export const RUN_PROGRESS_ACTOR_ENVIRONMENT = 'DEVKIT_RUN_PROGRESS_ACTOR';

/** Documented opt-out value for `DEVKIT_RUN_PROGRESS` so test harnesses never touch host state. */
export const RUN_PROGRESS_DISABLED = 'off';

export const RunProgressKindSchema = z.enum(RUN_PROGRESS_KINDS);
export type RunProgressKind = z.infer<typeof RunProgressKindSchema>;
/** What holds a run place: a wait does no work of its own and never takes one. */
export type RunWorkKind = Exclude<RunProgressKind, 'wait'>;

export const RunProgressStatusSchema = z.enum([
  'running',
  'passed',
  'failed',
  'aborted',
  /* A wait whose deadline came first. Nothing failed: what it waited for did not happen in time. */
  'expired',
]);
export type RunProgressStatus = z.infer<typeof RunProgressStatusSchema>;

export const RunProgressStepStatusSchema = z.enum([
  'pending',
  'running',
  'passed',
  'failed',
  'skipped',
]);
export type RunProgressStepStatus = z.infer<typeof RunProgressStepStatusSchema>;

export const RunProgressScopeSchema = z.strictObject({
  unit: z.string().min(1).max(200),
  manager: z.enum(['user', 'system']),
});
export type RunProgressScope = z.infer<typeof RunProgressScopeSchema>;

export const RunProgressPlanStepSchema = z.strictObject({
  name: z.string().min(1).max(200),
  wave: z.int().min(1),
});
export type RunProgressPlanStep = z.infer<typeof RunProgressPlanStepSchema>;

export const RunProgressStepSchema = z.strictObject({
  name: z.string().min(1).max(200),
  /** 1-based position of the step in plan order. */
  number: z.int().min(1),
  /** 1-based wave number; steps in the same wave may overlap. */
  wave: z.int().min(1),
  status: RunProgressStepStatusSchema,
  startedAt: UtcInstantSchema.nullable(),
  finishedAt: UtcInstantSchema.nullable(),
  durationMs: z.int().min(0).nullable(),
});
export type RunProgressStep = z.infer<typeof RunProgressStepSchema>;

export const RunProgressCurrentStepSchema = z.strictObject({
  name: z.string().min(1).max(200),
  /** 1-based position of the active step in the plan (`1..of`). */
  number: z.int().min(1),
  /** Total number of steps in the plan. */
  of: z.int().min(1),
  /** 1-based wave number of the active step. */
  wave: z.int().min(1),
  startedAt: UtcInstantSchema,
});
export type RunProgressCurrentStep = z.infer<typeof RunProgressCurrentStepSchema>;

export const RunProgressStepDurationSchema = z.strictObject({
  name: z.string().min(1).max(200),
  wave: z.int().min(1),
  durationMs: z.int().min(0),
});
export type RunProgressStepDuration = z.infer<typeof RunProgressStepDurationSchema>;

export const RunProgressPreviousSuccessSchema = z.strictObject({
  completedAt: UtcInstantSchema,
  totalDurationMs: z.int().min(0),
  steps: z.array(RunProgressStepDurationSchema).min(1),
});
export type RunProgressPreviousSuccess = z.infer<typeof RunProgressPreviousSuccessSchema>;

export const NodeRunProgressSchema = z.strictObject({
  id: z.uuid(),
  parentId: z.uuid().nullable(),
  admissionId: z.uuid().nullable(),
  namedRunId: z.uuid().nullable(),
  scope: RunProgressScopeSchema.nullable(),
  project: z.string().min(1).max(200).nullable(),
  cwd: z.string().min(1).max(4096).nullable().optional(),
  label: z.string().min(1).max(200),
  kind: RunProgressKindSchema,
  pid: z
    .int()
    .min(1)
    .max(2 ** 31 - 1),
  planDigest: Sha256HexSchema,
  status: RunProgressStatusSchema,
  startedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema.nullable(),
  /** Until when a wait waits. Only a run of kind `wait` has one. */
  deadlineAt: UtcInstantSchema.nullable().optional(),
  durationMs: z.int().min(0).nullable(),
  totalSteps: z.int().min(1),
  totalWaves: z.int().min(1),
  completedSteps: z.int().min(0),
  currentStep: RunProgressCurrentStepSchema.nullable(),
  failedStep: z.string().min(1).max(200).nullable(),
  steps: z.array(RunProgressStepSchema).min(1),
  previousSuccess: RunProgressPreviousSuccessSchema.nullable(),
  /** Optional structured actor joined from the `.actors/<id>.json` sidecar (omitted on disk in `<id>.json` for mixed-generation compatibility). */
  actor: ActorSchema.nullable().optional(),
});
export type NodeRunProgress = z.infer<typeof NodeRunProgressSchema>;

export const RunProgressActorFileSchema = z.strictObject({
  schema: z.literal(RUN_PROGRESS_ACTOR_SCHEMA),
  id: z.uuid(),
  actor: ActorSchema,
});

export const StrictRunProgressActorFileSchema = z.strictObject({
  schema: z.literal(RUN_PROGRESS_ACTOR_SCHEMA),
  id: z.uuid(),
  actor: StrictActorSchema,
});

export const RunProgressFileSchema = z.strictObject({
  schema: z.literal(RUN_PROGRESS_SCHEMA),
  process: ProcessInstanceSchema,
  progress: NodeRunProgressSchema,
});
export type RunProgressFile = z.infer<typeof RunProgressFileSchema>;

export const RunProgressHistoryFileSchema = z.strictObject({
  schema: z.literal(RUN_PROGRESS_HISTORY_SCHEMA),
  project: z.string().min(1).max(200),
  planDigest: Sha256HexSchema,
  kind: RunProgressKindSchema,
  completedAt: UtcInstantSchema,
  totalDurationMs: z.int().min(0),
  steps: z.array(RunProgressStepDurationSchema).min(1),
});
export type RunProgressHistoryFile = z.infer<typeof RunProgressHistoryFileSchema>;

export const RunProgressUnavailableReasonSchema = z.enum([
  'policy-unreadable',
  'store-unreadable',
  'record-invalid',
  'process-unavailable',
]);
export type RunProgressUnavailableReason = z.infer<
  typeof RunProgressUnavailableReasonSchema
>;

export const NodeRunProgressSnapshotSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    runs: z.array(NodeRunProgressSchema),
    /** Runs that declared no plan and failed within the retention window, oldest first. */
    unplannedFailures: z.array(NodeRunFailureSchema),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: RunProgressUnavailableReasonSchema,
    detail: z.string().min(1),
  }),
]);
export type NodeRunProgressSnapshot = z.infer<typeof NodeRunProgressSnapshotSchema>;

export const RunProgressVisibilitySchema = z.enum(['group', 'private']);
export type RunProgressVisibility = z.infer<typeof RunProgressVisibilitySchema>;

const RunProgressEnvironmentSchema = z.strictObject({
  root: z.string().min(1),
  runId: z.uuid().nullable(),
  parentId: z.uuid().nullable(),
  admissionId: z.uuid().nullable(),
  namedRunId: z.uuid().nullable(),
  label: z.string().min(1).max(200).nullable(),
  project: z.string().min(1).max(200).nullable(),
  scope: RunProgressScopeSchema.nullable(),
  visibility: RunProgressVisibilitySchema,
});
export type RunProgressEnvironment = z.infer<typeof RunProgressEnvironmentSchema>;

/** Stable digest of an executor kind and its ordered step plan. */
export function computeRunPlanDigest(
  kind: RunProgressKind,
  steps: readonly RunProgressPlanStep[],
): string {
  return canonicalDigest({
    kind,
    steps: steps.map((step) => ({ name: step.name, wave: step.wave })),
  });
}

/** Stable filename key for the last successful run of one project and one plan. */
export function computeRunHistoryKey(project: string, planDigest: string): string {
  return canonicalDigest({ project, planDigest });
}

export function formatRunProgressEnvironment(context: RunProgressEnvironment): string {
  return JSON.stringify(RunProgressEnvironmentSchema.parse(context));
}

export function parseRunProgressEnvironment(
  raw: string | undefined,
): RunProgressEnvironment | null {
  if (raw === undefined || raw === '' || raw === RUN_PROGRESS_DISABLED) return null;
  return RunProgressEnvironmentSchema.parse(JSON.parse(raw));
}

export function formatRunProgressActorEnvironment(actor: Actor): string {
  return JSON.stringify(StrictActorSchema.parse(actor));
}

export function parseRunProgressActorEnvironment(raw: string | undefined): Actor | null {
  if (raw === undefined || raw === '') return null;
  try {
    const parsed = ActorSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: malformed inherited DEVKIT_RUN_PROGRESS_ACTOR degrades fail-open to fresh actor resolution.
    return null;
  }
}

/** Active step inside a running descendant progress record linked via `parentId`. */
export const RunProgressActiveChildStepSchema = z.strictObject({
  runId: z.uuid(),
  label: z.string().min(1).max(200),
  kind: RunProgressKindSchema,
  stepName: z.string().min(1).max(200),
  /** 1-based position of the active child step in its own plan (`1..of`). */
  number: z.int().min(1),
  /** Total number of steps in the active child's plan. */
  of: z.int().min(1),
  /** 1-based wave number of the active child step. */
  wave: z.int().min(1),
  startedAt: UtcInstantSchema,
});
export type RunProgressActiveChildStep = z.infer<typeof RunProgressActiveChildStepSchema>;

/** Computed completion percentage and ETA derived from a `run-progress/v1` record. */
export const RunProgressSummarySchema = z.strictObject({
  /** Overall completion percentage (`0..100`); running steps cap at 95% of their own share. */
  percent: z.int().min(0).max(100),
  /** Whether weights come from measured `previousSuccess` durations or raw step counts. */
  basis: z.enum(['history', 'steps']),
  /** Estimated remaining milliseconds when running with history (0 when passed, `null` when unknown/failed). */
  estimatedRemainingMs: z.int().min(0).nullable(),
  /** Elapsed milliseconds from `startedAt` to `finishedAt` (or `now`). */
  elapsedMs: z.int().min(0),
  completedSteps: z.int().min(0),
  totalSteps: z.int().min(1),
  activeStepName: z.string().min(1).nullable(),
  /** Deepest currently running descendant step when the parent itself is still `running`, else `null`. */
  activeChildStep: RunProgressActiveChildStepSchema.nullable(),
});
export type RunProgressSummary = z.infer<typeof RunProgressSummarySchema>;

/**
 * Select the authoritative root record for a run or queue slot from a flat `readNodeRunProgress()`
 * list so finished child records linked via `parentId` never displace a still-running parent.
 *
 * Matching records that have no parent inside the matched set win over nested children; among
 * multiple roots, a `running` record wins over terminal records, then the newest `startedAt`.
 */
export function resolveRunProgressRoot(
  runs: readonly NodeRunProgress[],
  selector: {
    id?: string;
    admissionId?: string | null;
    namedRunId?: string | null;
  },
): NodeRunProgress | null {
  if (selector.id !== undefined) {
    return runs.find((run) => run.id === selector.id) ?? null;
  }
  const hasAdmission =
    selector.admissionId !== undefined && selector.admissionId !== null;
  const hasNamed = selector.namedRunId !== undefined && selector.namedRunId !== null;
  if (!hasAdmission && !hasNamed) return null;
  const matched = runs.filter(
    (run) =>
      (!hasAdmission || run.admissionId === selector.admissionId) &&
      (!hasNamed || run.namedRunId === selector.namedRunId),
  );
  if (matched.length === 0) return null;
  const matchedIds = new Set(matched.map((run) => run.id));
  const roots = matched.filter(
    (run) => run.parentId === null || !matchedIds.has(run.parentId),
  );
  const pool = roots.length > 0 ? roots : matched;
  return (
    [...pool].sort((left, right) => {
      const runningRank =
        Number(right.status === 'running') - Number(left.status === 'running');
      if (runningRank !== 0) return runningRank;
      const startedRank = right.startedAt.localeCompare(left.startedAt);
      if (startedRank !== 0) return startedRank;
      return left.id.localeCompare(right.id);
    })[0] ?? null
  );
}

/**
 * Resolve the deepest currently running descendant step beneath `parent` from a flat list of
 * `NodeRunProgress` records.
 *
 * Contract for nested `parentId` records:
 * - Only considered while `parent.status === 'running'`; terminal parents always yield `null`.
 * - Terminal children (`passed`, `failed`, `aborted`) are ignored so a completed sub-run never
 *   overrides or replaces a parent that is still executing later steps.
 * - Among multiple running descendants with an active `currentStep`, the deepest descendant wins
 *   (breaking ties by latest `currentStep.startedAt`, latest `startedAt`, then `id`).
 */
export function selectActiveChildStep(
  parent: NodeRunProgress,
  runs: readonly NodeRunProgress[],
): RunProgressActiveChildStep | null {
  if (parent.status !== 'running') return null;
  const childrenByParent = new Map<string, NodeRunProgress[]>();
  for (const run of runs) {
    if (run.parentId === null) continue;
    const bucket = childrenByParent.get(run.parentId);
    if (bucket) bucket.push(run);
    else childrenByParent.set(run.parentId, [run]);
  }
  const visited = new Set<string>([parent.id]);
  const queue: Array<{ run: NodeRunProgress; depth: number }> = [];
  for (const child of childrenByParent.get(parent.id) ?? []) {
    if (!visited.has(child.id)) {
      visited.add(child.id);
      queue.push({ run: child, depth: 1 });
    }
  }
  const candidates: Array<{ run: NodeRunProgress; depth: number }> = [];
  for (let index = 0; index < queue.length; index += 1) {
    const entry = queue[index];
    if (entry === undefined) continue;
    if (entry.run.status === 'running' && entry.run.currentStep !== null) {
      candidates.push(entry);
    }
    for (const child of childrenByParent.get(entry.run.id) ?? []) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        queue.push({ run: child, depth: entry.depth + 1 });
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    const depthRank = right.depth - left.depth;
    if (depthRank !== 0) return depthRank;
    const leftStepAt = left.run.currentStep?.startedAt ?? '';
    const rightStepAt = right.run.currentStep?.startedAt ?? '';
    const stepRank = rightStepAt.localeCompare(leftStepAt);
    if (stepRank !== 0) return stepRank;
    const startedRank = right.run.startedAt.localeCompare(left.run.startedAt);
    if (startedRank !== 0) return startedRank;
    return left.run.id.localeCompare(right.run.id);
  });
  const best = candidates[0]?.run;
  const step = best?.currentStep;
  if (!best || !step) return null;
  return RunProgressActiveChildStepSchema.parse({
    runId: best.id,
    label: best.label,
    kind: best.kind,
    stepName: step.name,
    number: step.number,
    of: step.of,
    wave: step.wave,
    startedAt: step.startedAt,
  });
}

/**
 * Single source of truth for progress percentage and ETA across CLIs and observers.
 *
 * When `previousSuccess` carries measured step durations, completed steps earn their full weight
 * and any active step earns elapsed time capped at 95% of its historical duration so a running
 * step never claims 100% before it finishes. Without history, percentage follows completed steps
 * and `estimatedRemainingMs` stays `null`.
 *
 * When `relatedRuns` (e.g. `snapshot.runs` from `readNodeRunProgress()`) is provided, the parent's
 * own steps remain authoritative for status, percent and ETA while any active running descendant
 * step is surfaced via `activeChildStep` (terminal children are ignored).
 */
export function summarizeRunProgress(
  run: NodeRunProgress,
  now: Date = new Date(),
  relatedRuns?: readonly NodeRunProgress[],
): RunProgressSummary {
  const startedMs = Date.parse(run.startedAt);
  const referenceMs = run.finishedAt ? Date.parse(run.finishedAt) : now.getTime();
  const elapsedMs = Math.max(0, Math.round(referenceMs - startedMs));
  const activeStepName = run.currentStep?.name ?? null;
  const activeChildStep = relatedRuns ? selectActiveChildStep(run, relatedRuns) : null;

  const historyWeights =
    run.previousSuccess && run.previousSuccess.totalDurationMs > 0
      ? new Map(
          run.previousSuccess.steps.map((step) => [
            `${step.wave}:${step.name}`,
            Math.max(1, step.durationMs),
          ]),
        )
      : null;

  const hasFullHistory =
    historyWeights !== null &&
    run.steps.every((step) => historyWeights.has(`${step.wave}:${step.name}`));

  if (run.status === 'passed') {
    return RunProgressSummarySchema.parse({
      percent: 100,
      basis: hasFullHistory ? 'history' : 'steps',
      estimatedRemainingMs: 0,
      elapsedMs,
      completedSteps: run.completedSteps,
      totalSteps: run.totalSteps,
      activeStepName: null,
      activeChildStep: null,
    });
  }

  if (hasFullHistory && historyWeights !== null) {
    const waves = new Map<number, RunProgressStep[]>();
    for (const step of run.steps) {
      const bucket = waves.get(step.wave);
      if (bucket) bucket.push(step);
      else waves.set(step.wave, [step]);
    }
    let totalWeight = 0;
    let earnedWeight = 0;
    for (const waveSteps of waves.values()) {
      let waveWeight = 0;
      let waveRemaining = 0;
      for (const step of waveSteps) {
        const weight = historyWeights.get(`${step.wave}:${step.name}`) ?? 1;
        if (weight > waveWeight) waveWeight = weight;
        let stepRemaining: number;
        if (step.status === 'passed' || step.status === 'skipped') {
          stepRemaining = 0;
        } else if (
          run.status === 'running' &&
          step.status === 'running' &&
          step.startedAt !== null
        ) {
          const stepElapsed = Math.max(0, referenceMs - Date.parse(step.startedAt));
          const stepEarned = Math.min(stepElapsed, weight * 0.95);
          stepRemaining = Math.max(0, weight - stepEarned);
        } else {
          stepRemaining = weight;
        }
        if (stepRemaining > waveRemaining) waveRemaining = stepRemaining;
      }
      totalWeight += waveWeight;
      earnedWeight += Math.max(0, waveWeight - waveRemaining);
    }
    const rawPercent =
      totalWeight > 0 ? Math.round((earnedWeight / totalWeight) * 100) : 0;
    const percent =
      run.status === 'running'
        ? Math.min(99, Math.max(0, rawPercent))
        : Math.min(100, Math.max(0, rawPercent));
    const estimatedRemainingMs =
      run.status === 'running'
        ? Math.max(0, Math.round(totalWeight - earnedWeight))
        : null;
    return RunProgressSummarySchema.parse({
      percent,
      basis: 'history',
      estimatedRemainingMs,
      elapsedMs,
      completedSteps: run.completedSteps,
      totalSteps: run.totalSteps,
      activeStepName,
      activeChildStep,
    });
  }

  const rawPercent = Math.round((run.completedSteps / run.totalSteps) * 100);
  const percent =
    run.status === 'running'
      ? Math.min(99, Math.max(0, rawPercent))
      : Math.min(100, Math.max(0, rawPercent));
  return RunProgressSummarySchema.parse({
    percent,
    basis: 'steps',
    estimatedRemainingMs: null,
    elapsedMs,
    completedSteps: run.completedSteps,
    totalSteps: run.totalSteps,
    activeStepName,
    activeChildStep,
  });
}
