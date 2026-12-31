import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { type Actor, StrictActorSchema } from './actor.ts';
import { loadOnDemand } from './load-on-demand.ts';
import { appendRunEnd } from './run-changes.ts';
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
  type RunProgressStepStatus,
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
import {
  isKeptByItsHolder,
  type RunRecorder,
  recordRun,
  runTimeSteps,
} from './run-record.ts';
import { keepRunTime, type RunTime } from './run-times.ts';

export interface RunProgressStepUpdate {
  readonly name: string;
  readonly wave?: number;
  readonly status: RunProgressStepStatus;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly durationMs?: number | null;
}

export interface RunProgressSession {
  readonly id: string | null;
  readonly root: string | null;
  startStep(name: string): Promise<void>;
  finishStep(name: string, status: 'passed' | 'failed' | 'skipped'): Promise<void>;
  updateSteps(steps: readonly RunProgressStepUpdate[]): Promise<void>;
  /** One more step after the others, for a run that takes work on while it runs. */
  addStep(name: string): Promise<void>;
  setLabel(label: string): Promise<void>;
  finish(
    status: 'passed' | 'failed' | 'expired' | 'aborted',
    failedStep?: string | null,
  ): Promise<void>;
  childEnvironment(): Record<string, string>;
}

const NOOP_SESSION: RunProgressSession = {
  id: null,
  root: null,
  startStep: async () => {},
  finishStep: async () => {},
  updateSteps: async () => {},
  addStep: async () => {},
  setLabel: async () => {},
  finish: async () => {},
  childEnvironment: () => ({}),
};

export interface OpenRunProgressInput {
  kind: RunProgressKind;
  label: string;
  project?: string | null;
  /** Until when a run of kind `wait` waits. */
  deadlineAt?: Date;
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
    // tolerates: a malformed actor override never blocks progress observation; it is said as not known.
    return { kind: 'unknown' };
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
    const ambient = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
    /* The run around this program is kept in its own root, and its number names nothing in another one. */
    const inherited = ambient?.root === input.progressRoot ? ambient : null;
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

/**
 * The time of a plan that is the whole of a run whose holder keeps nothing of it: a wait, or a process
 * that is gone. A living holder keeps the run itself, with what only it knows.
 */
function runTimeOf(
  state: NodeRunProgress,
  status: 'passed' | 'failed',
  project: string | null,
  actor: Actor | null,
): RunTime {
  return {
    schema: 'run-time/v1',
    id: state.id,
    parentId: state.parentId,
    releaseId: null,
    label: state.label,
    project,
    cwd: state.cwd ?? null,
    repository: null,
    kind: state.kind,
    status,
    actor,
    task: null,
    moreTasks: [],
    deliveries: [],
    queuedAt: null,
    waited: null,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt ?? state.updatedAt,
    durationMs: state.durationMs ?? 0,
    failedStep: state.failedStep,
    steps: runTimeSteps(state.steps),
    usage: null,
    revision: null,
    command: null,
    shortPlace: false,
    outOfTurn: null,
    undeclaredResources: null,
    sourcesAt: null,
    stepsJudged: false,
  };
}

/** The last success of a plan, by which this run of it estimates what is left. */
async function readLastSuccess(
  root: string,
  project: string,
  planDigest: string,
  report: (line: string) => void,
): Promise<RunProgressPreviousSuccess | null> {
  try {
    const prior = await readRunProgressHistory(root, project, planDigest);
    if (prior === null) return null;
    const { completedAt, totalDurationMs, steps } = prior;
    return { completedAt, totalDurationMs, steps };
  } catch (error) {
    report(
      `→ run progress history unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function sanitizeProgressName(raw: string, fallback: string, maxLength = 200): string {
  let out = '';
  let previousSpace = false;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    const isSpaceOrControl = code <= 0x20 || code === 0x7f;
    if (isSpaceOrControl) {
      if (!previousSpace && out.length > 0) {
        out += ' ';
        previousSpace = true;
      }
    } else {
      out += ch;
      previousSpace = false;
    }
  }
  const cleaned = out.trim();
  const base = cleaned.length > 0 ? cleaned : fallback;
  return base.slice(0, maxLength);
}

function normalizeUtcInstant(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function normalizeStepUpdates(
  rawSteps: readonly RunProgressStepUpdate[],
  nowInstant: string,
): { steps: RunProgressStep[]; totalWaves: number } | null {
  if (rawSteps.length === 0) return null;
  let totalWaves = 1;
  const seenNames = new Map<string, number>();
  const steps: RunProgressStep[] = rawSteps.map((step, index) => {
    const wave = Math.max(1, Math.trunc(step.wave ?? 1));
    if (wave > totalWaves) totalWaves = wave;
    const baseName = sanitizeProgressName(step.name, `step ${index + 1}`);
    const count = (seenNames.get(baseName) ?? 0) + 1;
    seenNames.set(baseName, count);
    const suffix = count === 1 ? '' : ` #${count}`;
    const name = `${baseName.slice(0, 200 - suffix.length)}${suffix}`;
    if (step.status === 'pending') {
      return {
        name,
        number: index + 1,
        wave,
        status: 'pending',
        startedAt: null,
        finishedAt: null,
        durationMs: null,
      };
    }
    if (step.status === 'running') {
      return {
        name,
        number: index + 1,
        wave,
        status: 'running',
        startedAt: normalizeUtcInstant(step.startedAt) ?? nowInstant,
        finishedAt: null,
        durationMs: null,
      };
    }
    const finishedAt = normalizeUtcInstant(step.finishedAt) ?? nowInstant;
    const startedAt = normalizeUtcInstant(step.startedAt) ?? finishedAt;
    const durationMs =
      step.durationMs !== undefined &&
      step.durationMs !== null &&
      Number.isFinite(step.durationMs)
        ? Math.max(0, Math.round(step.durationMs))
        : Math.max(0, Math.round(Date.parse(finishedAt) - Date.parse(startedAt)));
    return {
      name,
      number: index + 1,
      wave,
      status: step.status,
      startedAt,
      finishedAt,
      durationMs,
    };
  });
  return { steps, totalWaves };
}

/** Name the step a failed run stopped at; what an expired or aborted wait waited for has not happened yet. */
function settleSteps(
  state: NodeRunProgress,
  outcome: 'passed' | 'failed' | 'expired' | 'aborted',
  failedStep: string | null | undefined,
): void {
  state.failedStep =
    outcome === 'failed'
      ? (failedStep ??
        state.failedStep ??
        state.steps.find((step) => step.status === 'failed')?.name ??
        state.steps.find((step) => step.status === 'running')?.name ??
        null)
      : null;
  if (outcome !== 'expired' && outcome !== 'aborted') return;
  for (const step of state.steps)
    if (step.status === 'running') {
      step.status = 'pending';
      step.startedAt = null;
    }
}

/** Keep the last success of a plan, by which the next run of it estimates what is left. */
async function keepLastSuccess(
  store: { root: string; visibility: RunProgressVisibility },
  state: NodeRunProgress,
  report: (line: string) => void,
): Promise<void> {
  const { project, planDigest, kind, finishedAt, durationMs, steps } = state;
  if (
    project === null ||
    finishedAt === null ||
    !steps.every((step) => step.status === 'passed' && step.durationMs !== null)
  )
    return;
  try {
    await writeRunProgressHistory(
      store.root,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project,
        planDigest,
        kind,
        completedAt: finishedAt,
        totalDurationMs: durationMs ?? 0,
        steps: steps.map((step) => ({
          name: step.name,
          wave: step.wave,
          durationMs: step.durationMs ?? 0,
        })),
      },
      store.visibility,
    );
  } catch (error) {
    report(
      `→ run progress history write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function createRunProgressHandle(input: {
  readonly id: string;
  readonly root: string;
  readonly visibility: RunProgressVisibility;
  readonly processInstance: ProcessInstance;
  readonly state: NodeRunProgress;
  readonly context: RunProgressEnvironment;
  readonly project: string | null;
  readonly actor: Actor | null;
  readonly isWait: boolean;
  readonly startedDate: Date;
  readonly startedMs: number;
  readonly recorder: RunRecorder | null;
  readonly maintenance: Promise<void>;
  readonly now: () => Date;
  readonly report: (line: string) => void;
}): RunProgressSession {
  const {
    id,
    root,
    visibility,
    processInstance,
    state,
    context,
    project,
    actor,
    isWait,
    startedDate,
    startedMs,
    recorder,
    maintenance,
    now,
    report,
  } = input;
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
    actor === null ? null : formatRunProgressActorEnvironment(actor);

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
    addStep(name: string): Promise<void> {
      return this.updateSteps([
        ...state.steps,
        { name, wave: state.totalWaves + 1, status: 'pending' },
      ]);
    },
    async updateSteps(rawSteps: readonly RunProgressStepUpdate[]): Promise<void> {
      if (closed) return;
      const instant = now().toISOString();
      const normalized = normalizeStepUpdates(rawSteps, instant);
      if (normalized === null) return;
      state.steps = normalized.steps;
      state.totalSteps = normalized.steps.length;
      state.totalWaves = normalized.totalWaves;
      state.planDigest = computeRunPlanDigest(
        state.kind,
        normalized.steps.map(({ name, wave }) => ({ name, wave })),
      );
      state.completedSteps = completedCount(state.steps);
      state.currentStep = activeCurrentStep(state.steps);
      state.failedStep =
        state.steps.find((step) => step.status === 'failed')?.name ?? null;
      state.updatedAt = instant;
      await flush();
    },
    async setLabel(nextLabel: string): Promise<void> {
      if (closed) return;
      const sanitized = sanitizeProgressName(nextLabel, '');
      if (sanitized === '' || sanitized === state.label) return;
      state.label = sanitized;
      state.updatedAt = now().toISOString();
      await flush();
    },
    async finish(
      outcome: 'passed' | 'failed' | 'expired' | 'aborted',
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
      settleSteps(state, outcome, failedStep);
      await flush();
      if (isWait || outcome === 'expired' || outcome === 'aborted') {
        await maintenance;
        return;
      }
      if (outcome === 'passed')
        await keepLastSuccess({ root, visibility }, state, report);
      try {
        /* A plan that is the whole of a named run stands with the other runs of that name. */
        if (recorder === null) {
          // tolerates: a holder that cannot be read may keep nothing; a second line loses no run.
          if (!(await isKeptByItsHolder(root, id).catch(() => false))) {
            const run = runTimeOf(state, outcome, context.project ?? project, actor);
            await keepRunTime(root, run, visibility);
            await appendRunEnd(root, run, visibility);
          }
        } else
          await recorder.end(outcome, {
            startedAt: startedDate,
            finishedAt: finishedDate,
          });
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
  /* A plan followed in a place is that run, also when the run was started inside another one. */
  const claimsOuterId = context.runId !== null;
  const id = context.runId ?? randomUUID();
  const { parentId } = context;
  const project = input.project ?? context.project ?? null;
  const cwd = resolveRunProgressCwd(input.cwd);
  /* One started inside another run goes by the name of its plan, which says more than the place does. */
  const label =
    claimsOuterId && parentId === null && context.label !== null
      ? context.label
      : input.label;
  const planDigest = computeRunPlanDigest(input.kind, input.steps);

  /* How long others took says nothing about the next wait: it is neither estimated from nor kept. */
  const isWait = input.kind === 'wait';
  const previousSuccess =
    project === null || isWait
      ? null
      : await readLastSuccess(root, project, planDigest, report);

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
    ...(input.deadlineAt === undefined
      ? {}
      : { deadlineAt: input.deadlineAt.toISOString() }),
    ...(isWait ? { actor } : {}),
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

  if (actor !== null && !isWait) {
    try {
      await writeRunProgressActorFile(root, id, actor, visibility);
    } catch (error) {
      report(
        `→ run progress actor write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /* A plan that is the whole of a named run is recorded by the run; any other is a run of its own. */
  const recorder: RunRecorder | null =
    claimsOuterId || isWait
      ? null
      : await recordRun(
          {
            root,
            visibility,
            id,
            parentId,
            label,
            kind: input.kind,
            project,
            actor,
            task: null,
            queuedAt: null,
            environment,
            cwd,
            scopeUnit: null,
          },
          {
            planned: async () => ({
              steps: runTimeSteps(state.steps),
              failedStep: state.failedStep,
            }),
            report,
            own: true,
            now,
          },
        );

  // tolerates: sweeping expired sibling progress files is maintenance and never blocks the active run.
  const maintenance = sweepExpiredRunProgress(root, {
    now,
    ...(input.retentionMs === undefined ? {} : { retentionMs: input.retentionMs }),
  }).catch(() => undefined);

  return createRunProgressHandle({
    id,
    root,
    visibility,
    processInstance,
    state,
    context,
    project,
    actor,
    isWait,
    startedDate,
    startedMs,
    recorder,
    maintenance,
    now,
    report,
  });
}
