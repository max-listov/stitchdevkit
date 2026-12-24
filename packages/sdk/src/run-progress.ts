import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { type Actor, StrictActorSchema } from './actor.ts';
import { loadOnDemand } from './load-on-demand.ts';
import {
  computeRunPlanDigest,
  formatRunProgressActorEnvironment,
  formatRunProgressEnvironment,
  type NodeRunProgress,
  NodeRunProgressSchema,
  parseRunProgressActorEnvironment,
  parseRunProgressEnvironment,
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ENVIRONMENT,
  RUN_PROGRESS_HISTORY_SCHEMA,
  RUN_PROGRESS_SCHEMA,
  type RunProgressCurrentStep,
  type RunProgressEnvironment,
  type RunProgressKind,
  type RunProgressPlanStep,
  type RunProgressPreviousSuccess,
  type RunProgressStep,
  type RunProgressVisibility,
} from './run-progress-contract.ts';
import {
  readRunProgressHistory,
  sweepExpiredRunProgress,
  writeRunProgressActorFile,
  writeRunProgressFile,
  writeRunProgressHistory,
} from './run-progress-files.ts';
import {
  isHostRunProgressRoot,
  refusesRealNodeRoot,
  resolveStandaloneProgressContext,
} from './run-progress-store.ts';
import { keepRunTime, type RunTime } from './run-times.ts';

export interface RunProgressSession {
  readonly id: string | null;
  readonly root: string | null;
  startStep(name: string): Promise<void>;
  finishStep(name: string, status: 'passed' | 'failed' | 'skipped'): Promise<void>;
  finish(status: 'passed' | 'failed', failedStep?: string | null): Promise<void>;
  childEnvironment(): Record<string, string>;
}

const NOOP_SESSION: RunProgressSession = {
  id: null,
  root: null,
  startStep: async () => {},
  finishStep: async () => {},
  finish: async () => {},
  childEnvironment: () => ({}),
};

export interface OpenRunProgressInput {
  kind: RunProgressKind;
  label: string;
  project?: string | null;
  /** Working directory associated with the run for diagnostics (`null` when unavailable). */
  cwd?: string | null;
  steps: readonly RunProgressPlanStep[];
  /** Explicit progress directory; overrides environment and ambient node discovery. */
  progressRoot?: string;
  /** Override file/directory visibility (`group` for shared node state, `private` for user-local). */
  visibility?: RunProgressVisibility;
  /** Environment to read inherited run-progress lineage from; defaults to `Bun.env`. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Clock hook for deterministic tests. */
  now?: () => Date;
  /** Retention window for sweeping expired sibling records. */
  retentionMs?: number;
  /** Observational diagnostics sink; never fails the run itself. */
  report?: (line: string) => void;
  /** Optional already-resolved actor; overrides `DEVKIT_RUN_PROGRESS_ACTOR` and skips local resolution. */
  actor?: Actor | null;
}

function activeCurrentStep(
  steps: readonly RunProgressStep[],
): RunProgressCurrentStep | null {
  const running = steps.find((step) => step.status === 'running');
  if (running === undefined || running.startedAt === null) return null;
  return {
    name: running.name,
    number: running.number,
    of: steps.length,
    wave: running.wave,
    startedAt: running.startedAt,
  };
}

function completedCount(steps: readonly RunProgressStep[]): number {
  return steps.filter(
    (step) =>
      step.status === 'passed' || step.status === 'failed' || step.status === 'skipped',
  ).length;
}

function resolveStepsPlan(
  rawSteps: readonly RunProgressPlanStep[],
): { steps: RunProgressStep[]; totalWaves: number } | null {
  if (rawSteps.length === 0) return null;
  let totalWaves = 1;
  const steps: RunProgressStep[] = rawSteps.map((step, index) => {
    const wave = Math.max(1, Math.trunc(step.wave));
    if (wave > totalWaves) totalWaves = wave;
    return {
      name: step.name,
      number: index + 1,
      wave,
      status: 'pending',
      startedAt: null,
      finishedAt: null,
      durationMs: null,
    };
  });
  return { steps, totalWaves };
}

function resolveRunProgressCwd(explicit: string | null | undefined): string | null {
  if (explicit === null) return null;
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    return trimmed.length > 0 ? path.resolve(trimmed) : null;
  }
  try {
    const current = process.cwd();
    return current.length > 0 ? current : null;
  } catch {
    // tolerates: a removed working directory leaves cwd null rather than breaking progress observation.
    return null;
  }
}

async function resolveRunProgressActor(
  input: Pick<OpenRunProgressInput, 'actor' | 'environment'>,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<Actor | null> {
  if (input.actor !== undefined) {
    if (input.actor === null) return null;
    const parsed = StrictActorSchema.safeParse(input.actor);
    return parsed.success ? parsed.data : null;
  }
  const inheritedActor = parseRunProgressActorEnvironment(
    environment[RUN_PROGRESS_ACTOR_ENVIRONMENT],
  );
  if (inheritedActor !== null) return inheritedActor;
  try {
    // load-on-demand: a run whose actor came with its environment resolves none.
    const { resolveActorAsync } = await loadOnDemand(
      () => import('../release/src/actor/resolve.ts'),
    );
    return await resolveActorAsync(
      input.environment !== undefined ? { env: input.environment } : undefined,
    );
  } catch {
    // tolerates: malformed actor override env or transient resolver error never blocks progress observation.
    return null;
  }
}

async function resolveProgressContext(
  input: Pick<OpenRunProgressInput, 'progressRoot' | 'visibility'>,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<RunProgressEnvironment | null> {
  if (input.progressRoot !== undefined) {
    if (
      refusesRealNodeRoot(environment) &&
      (await isHostRunProgressRoot(input.progressRoot))
    ) {
      return null;
    }
    const inherited = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
    return {
      root: input.progressRoot,
      runId: inherited?.runId ?? null,
      parentId: inherited?.parentId ?? null,
      admissionId: inherited?.admissionId ?? null,
      namedRunId: inherited?.namedRunId ?? null,
      label: inherited?.label ?? null,
      project: inherited?.project ?? null,
      scope: inherited?.scope ?? null,
      visibility: input.visibility ?? inherited?.visibility ?? 'private',
    };
  }
  return resolveStandaloneProgressContext(environment);
}

/** The time of a finished run, from its own record. */
function runTimeOf(
  state: NodeRunProgress,
  status: 'passed' | 'failed',
  project: string | null,
): RunTime {
  return {
    schema: 'run-time/v1',
    id: state.id,
    label: state.label,
    project,
    kind: state.kind,
    status,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt ?? state.updatedAt,
    durationMs: state.durationMs ?? 0,
    failedStep: state.failedStep,
    steps: state.steps.map(({ name, wave, status: outcome, durationMs }) => ({
      name,
      wave,
      status: outcome,
      durationMs,
    })),
  };
}

/**
 * Open a live node progress record for an executor run (quality check, gate waves, consumer
 * verify, release). Observational by design: if the progress store cannot be written, the error
 * is reported and a no-op handle is returned so observation never breaks the run itself.
 */
export async function openRunProgress(
  input: OpenRunProgressInput,
): Promise<RunProgressSession> {
  const planned = resolveStepsPlan(input.steps);
  if (planned === null) return NOOP_SESSION;

  const report = input.report ?? ((line: string) => console.error(line));
  const now = input.now ?? (() => new Date());
  const environment = input.environment ?? Bun.env;

  let context: RunProgressEnvironment | null;
  try {
    context = await resolveProgressContext(input, environment);
  } catch (error) {
    report(
      `→ run progress observation unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return NOOP_SESSION;
  }
  if (context === null) return NOOP_SESSION;

  const observedProcess = await observeProcessInstance(process.pid);
  if (observedProcess.state !== 'observed') {
    report('→ run progress observation unavailable: process identity unreadable');
    return NOOP_SESSION;
  }

  const actor = await resolveRunProgressActor(input, environment);

  const processInstance: ProcessInstance = observedProcess.instance;
  const root = context.root;
  const visibility: RunProgressVisibility = input.visibility ?? context.visibility;
  const claimsOuterId = context.parentId === null && context.runId !== null;
  const id = claimsOuterId && context.runId !== null ? context.runId : randomUUID();
  const parentId = claimsOuterId ? null : context.parentId;
  const project = input.project ?? context.project ?? null;
  const cwd = resolveRunProgressCwd(input.cwd);
  const label = claimsOuterId && context.label !== null ? context.label : input.label;
  const planDigest = computeRunPlanDigest(input.kind, input.steps);

  let previousSuccess: RunProgressPreviousSuccess | null = null;
  if (project !== null) {
    try {
      const prior = await readRunProgressHistory(root, project, planDigest);
      if (prior !== null) {
        previousSuccess = {
          completedAt: prior.completedAt,
          totalDurationMs: prior.totalDurationMs,
          steps: prior.steps,
        };
      }
    } catch (error) {
      report(
        `→ run progress history unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const startedDate = now();
  const startedAt = startedDate.toISOString();
  const startedMs = startedDate.getTime();
  const state: NodeRunProgress = NodeRunProgressSchema.parse({
    id,
    parentId,
    admissionId: context.admissionId,
    namedRunId: context.namedRunId,
    scope: context.scope,
    project,
    cwd,
    label,
    kind: input.kind,
    pid: process.pid,
    planDigest,
    status: 'running',
    startedAt,
    updatedAt: startedAt,
    finishedAt: null,
    durationMs: null,
    totalSteps: planned.steps.length,
    totalWaves: planned.totalWaves,
    completedSteps: 0,
    currentStep: null,
    failedStep: null,
    steps: planned.steps,
    previousSuccess,
  });

  try {
    await writeRunProgressFile(
      root,
      { schema: RUN_PROGRESS_SCHEMA, process: processInstance, progress: state },
      visibility,
    );
  } catch (error) {
    report(
      `→ run progress write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return NOOP_SESSION;
  }

  if (actor !== null && actor.kind !== 'unknown') {
    try {
      await writeRunProgressActorFile(root, id, actor, visibility);
    } catch (error) {
      report(
        `→ run progress actor write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // tolerates: sweeping expired sibling progress files is maintenance and never blocks the active run.
  const maintenance = sweepExpiredRunProgress(root, {
    now,
    ...(input.retentionMs === undefined ? {} : { retentionMs: input.retentionMs }),
  }).catch(() => undefined);

  let closed = false;
  let pendingWrite: Promise<void> = Promise.resolve();
  let dirty = false;

  const flush = (): Promise<void> => {
    dirty = true;
    const next = pendingWrite.then(async () => {
      if (!dirty) return;
      dirty = false;
      const snapshot: NodeRunProgress = {
        ...state,
        steps: state.steps.map((step) => ({ ...step })),
      };
      try {
        await writeRunProgressFile(
          root,
          { schema: RUN_PROGRESS_SCHEMA, process: processInstance, progress: snapshot },
          visibility,
        );
      } catch (error) {
        report(
          `→ run progress update failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    pendingWrite = next;
    return next;
  };

  const childEnvValue = formatRunProgressEnvironment({
    root,
    runId: null,
    parentId: id,
    admissionId: context.admissionId,
    namedRunId: context.namedRunId,
    label: null,
    project,
    scope: context.scope,
    visibility,
  });
  const childActorEnvValue =
    actor !== null && actor.kind !== 'unknown'
      ? formatRunProgressActorEnvironment(actor)
      : null;

  return {
    id,
    root,
    async startStep(name: string): Promise<void> {
      if (closed) return;
      const step = state.steps.find(
        (candidate) => candidate.name === name && candidate.status === 'pending',
      );
      if (step === undefined) return;
      const instant = now().toISOString();
      step.status = 'running';
      step.startedAt = instant;
      state.updatedAt = instant;
      state.currentStep = activeCurrentStep(state.steps);
      await flush();
    },
    async finishStep(
      name: string,
      outcome: 'passed' | 'failed' | 'skipped',
    ): Promise<void> {
      if (closed) return;
      const step =
        state.steps.find(
          (candidate) => candidate.name === name && candidate.status === 'running',
        ) ??
        state.steps.find(
          (candidate) => candidate.name === name && candidate.status === 'pending',
        );
      if (step === undefined) return;
      const finishedDate = now();
      const instant = finishedDate.toISOString();
      if (step.startedAt === null) step.startedAt = instant;
      step.status = outcome;
      step.finishedAt = instant;
      step.durationMs = Math.max(
        0,
        Math.round(finishedDate.getTime() - Date.parse(step.startedAt)),
      );
      if (outcome === 'failed' && state.failedStep === null) {
        state.failedStep = step.name;
      }
      state.updatedAt = instant;
      state.completedSteps = completedCount(state.steps);
      state.currentStep = activeCurrentStep(state.steps);
      await flush();
    },
    async finish(
      outcome: 'passed' | 'failed',
      failedStep?: string | null,
    ): Promise<void> {
      if (closed) return;
      closed = true;
      const finishedDate = now();
      const instant = finishedDate.toISOString();
      state.status = outcome;
      state.updatedAt = instant;
      state.finishedAt = instant;
      state.durationMs = Math.max(0, Math.round(finishedDate.getTime() - startedMs));
      state.completedSteps = completedCount(state.steps);
      state.currentStep = null;
      if (outcome === 'failed') {
        state.failedStep =
          failedStep ??
          state.failedStep ??
          state.steps.find((step) => step.status === 'failed')?.name ??
          state.steps.find((step) => step.status === 'running')?.name ??
          null;
      } else {
        state.failedStep = null;
      }
      await flush();
      if (
        outcome === 'passed' &&
        project !== null &&
        state.steps.every((step) => step.status === 'passed' && step.durationMs !== null)
      ) {
        try {
          await writeRunProgressHistory(
            root,
            {
              schema: RUN_PROGRESS_HISTORY_SCHEMA,
              project,
              planDigest,
              kind: input.kind,
              completedAt: instant,
              totalDurationMs: state.durationMs,
              steps: state.steps.map((step) => ({
                name: step.name,
                wave: step.wave,
                durationMs: step.durationMs ?? 0,
              })),
            },
            visibility,
          );
        } catch (error) {
          report(
            `→ run progress history write failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      try {
        /* A plan that is the whole of a named run stands with the other runs of that name. */
        const owner = claimsOuterId ? (context.project ?? project) : project;
        await keepRunTime(root, runTimeOf(state, outcome, owner), visibility);
      } catch (error) {
        report(
          `→ the time of the run was not kept: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await maintenance;
    },
    childEnvironment(): Record<string, string> {
      return {
        [RUN_PROGRESS_ENVIRONMENT]: childEnvValue,
        ...(childActorEnvValue !== null
          ? { [RUN_PROGRESS_ACTOR_ENVIRONMENT]: childActorEnvValue }
          : {}),
      };
    },
  };
}
