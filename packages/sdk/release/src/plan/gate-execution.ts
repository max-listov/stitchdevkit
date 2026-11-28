import { statSync } from 'node:fs';
import { canonicalDigest } from '../../../src/index.ts';
import { openRunProgress, type RunProgressSession } from '../../../src/run-progress.ts';
import { gatedOutputsDigest } from '../artifact/gated-outputs.ts';
import { declaredStageConcurrency } from '../build/stage-concurrency.ts';
import type { ReleaseGateCommand, ReleaseGateStep } from '../contract/commands.ts';
import {
  FULL_PROJECT_GATE,
  partitionReleaseGates,
  partitionReleaseGatesByExecution,
  resolveReleaseGateBatches,
} from '../contract/commands.ts';
import { resolveReleaseCommand } from '../contract/environment.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ReleaseProjectSchema } from '../contract/project-validation.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  StageCommandFailed,
  type StageOperatorInput,
} from '../engine/command.ts';
import {
  commandWasExecuted,
  type ExecutedCommandWitness,
} from '../engine/command-satisfaction.ts';
import { renderReleaseProgress } from '../progress/progress-render.ts';
import type {
  ReleaseProgress,
  ReleaseProgressBody,
} from '../progress/progress-stream.ts';
import { activeReleaseProgress, progressText } from '../progress/progress-stream.ts';
import { batchReleaseGates } from './component-plan.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from './component-plan-contract.ts';

/** Bytes of a failed gate's output its event points at: the end of it, where a runner reports. */
const GATE_FAILURE_TAIL_BYTES = 16_384;

/** A gate with the wave it is reported under. */
interface ScheduledGate {
  step: ReleaseGateStep;
  wave: number;
}

/** What one wave has reported so far. */
interface WaveReport {
  remaining: number;
  startedAt: number | null;
  failed: boolean;
}

/**
 * Run the gates within the node concurrency limit, each as soon as its own dependencies have
 * passed, reporting to the release's progress stream when there is one. A wave is where a gate is
 * reported, not a barrier: a gate of a later wave starts while an earlier wave still runs when
 * nothing it depends on is in it. Phases stay a barrier: no `validate` gate starts before every
 * `prepare` gate has passed. After a failure no gate of a later wave starts and no gate that
 * depends on the failed one; the run is named after the earliest failed wave, and every wave
 * that began is reported finished, failed when a gate of it failed or never ran. A failed gate's
 * event names the end of its output in the gate's own file rather than carrying the output.
 */
async function runGateWaves(input: {
  batches: ReleaseGateStep[][];
  projectRoot: string;
  projectId?: string;
  env?: Record<string, string | undefined>;
  alreadyExecuted?: readonly ExecutedCommandWitness[];
  disableBunAutoInstall?: boolean;
}): Promise<void> {
  const progress = activeReleaseProgress();
  const runProgress = await openRunProgress({
    kind: 'gate',
    label: 'release-gates',
    ...(input.projectId === undefined ? {} : { project: input.projectId }),
    cwd: input.projectRoot,
    steps: input.batches.flatMap((batch, waveIndex) =>
      batch.map((step) => ({ name: step.id, wave: waveIndex + 1 })),
    ),
    ...(input.env ? { environment: { ...Bun.env, ...input.env } } : {}),
  });
  const of = input.batches.length;
  const limit = declaredStageConcurrency();
  const waiting: ScheduledGate[] = input.batches.flatMap((batch, wave) =>
    batch.map((step) => ({ step, wave })),
  );
  const scheduled = new Set(waiting.map((gate) => gate.step.id));
  const waves: WaveReport[] = input.batches.map((batch) => ({
    remaining: batch.length,
    startedAt: null,
    failed: false,
  }));
  const passed = new Set<string>();
  const failures: { wave: number; stepId: string; error: Error }[] = [];
  let preparing = waiting.filter((gate) => gate.step.phase === 'prepare').length;
  let running = 0;
  const settled = Promise.withResolvers<void>();

  const failedWave = (): number | null =>
    failures.length ? Math.min(...failures.map((failure) => failure.wave)) : null;
  const ready = (gate: ScheduledGate): boolean => {
    const stopAfter = failedWave();
    return (
      (stopAfter === null || gate.wave <= stopAfter) &&
      (gate.step.phase === 'prepare' || preparing === 0) &&
      gate.step.dependsOn.every(
        (dependency) => !scheduled.has(dependency) || passed.has(dependency),
      )
    );
  };
  const reportWaveStarted = (wave: number): void => {
    const report = waves[wave];
    if (!report || report.startedAt !== null) return;
    report.startedAt = performance.now();
    const started = {
      kind: 'wave.started',
      wave: wave + 1,
      of,
      gates: (input.batches[wave] ?? []).map((step) => step.id),
    } satisfies ReleaseProgressBody;
    if (progress) progress.emit(started);
    else console.log(renderReleaseProgress(started));
  };
  const reportWaveFinished = (wave: number): void => {
    const report = waves[wave];
    if (!report || report.startedAt === null) return;
    progress?.record({
      kind: 'wave.finished',
      wave: wave + 1,
      of,
      outcome: report.failed ? 'failed' : 'passed',
      durationMs: Math.round(performance.now() - report.startedAt),
    });
    report.startedAt = null;
  };
  /* A failure of the scheduler itself, as when the progress stream refuses a record, ends the run. */
  const guarded =
    <T>(step: (value: T) => void) =>
    (value: T): void => {
      try {
        step(value);
      } catch (error) {
        settled.reject(error);
      }
    };
  const finish = (gate: ScheduledGate, error: Error | null): void => {
    running -= 1;
    const report = waves[gate.wave];
    if (error) {
      failures.push({ wave: gate.wave, stepId: gate.step.id, error });
      if (report) report.failed = true;
    } else {
      passed.add(gate.step.id);
      if (gate.step.phase === 'prepare') preparing -= 1;
    }
    if (report) {
      report.remaining -= 1;
      if (report.remaining === 0) reportWaveFinished(gate.wave);
    }
    advance();
  };
  function advance(): void {
    for (const gate of [...waiting]) {
      if (limit !== undefined && running >= limit) break;
      if (!ready(gate)) continue;
      waiting.splice(waiting.indexOf(gate), 1);
      running += 1;
      reportWaveStarted(gate.wave);
      void runGate(gate.step, gate.wave === 0, input, progress, runProgress).then(
        guarded((outcome) => finish(gate, outcome.error)),
        guarded((error: unknown) =>
          finish(gate, error instanceof Error ? error : new Error(String(error))),
        ),
      );
    }
    if (running === 0) settled.resolve();
  }
  guarded(() => advance())(undefined);
  try {
    await settled.promise;
  } catch (error) {
    await runProgress.finish('failed', failures[0]?.stepId ?? null);
    throw error;
  }
  const stopAfter = failedWave();
  if (stopAfter !== null) {
    /* Every wave that began is closed: one a failure kept from finishing did not pass. */
    for (const [wave, report] of waves.entries()) {
      if (report.remaining > 0) report.failed = true;
      reportWaveFinished(wave);
    }
    const orderedFailures = failures.toSorted((left, right) => left.wave - right.wave);
    await runProgress.finish('failed', orderedFailures[0]?.stepId ?? null);
    throw new AggregateError(
      orderedFailures.map((failure) => failure.error),
      `Release gate wave ${stopAfter + 1} failed`,
    );
  }
  if (waiting.length) {
    await runProgress.finish('failed', waiting[0]?.step.id ?? null);
    throw new Error(
      `Release gates never became ready: ${waiting.map((gate) => gate.step.id).join(', ')}`,
    );
  }
  await runProgress.finish('passed');
}

async function runGate(
  step: ReleaseGateStep,
  firstWave: boolean,
  input: Parameters<typeof runGateWaves>[0],
  progress: ReleaseProgress | null,
  runProgress: RunProgressSession,
): Promise<{ error: Error | null }> {
  const { command } = step;
  const text = progressText(`${command.executable} ${command.args.join(' ')}`);
  const startedAt = performance.now();
  const outputCopy = progress?.gateOutputFile(step.id);
  const childProgress = runProgress.childEnvironment();
  const gateEnv =
    Object.keys(childProgress).length > 0
      ? { ...(input.env ?? {}), ...childProgress }
      : input.env;
  const invocation: StageOperatorInput = {
    ...resolveReleaseCommand(input.projectRoot, command),
    ...(gateEnv ? { env: gateEnv } : {}),
    ...(input.disableBunAutoInstall ? { disableBunAutoInstall: true } : {}),
    ...(input.disableBunAutoInstall ? { preserveFailureOutput: true } : {}),
    ...(outputCopy ? { outputCopy } : {}),
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  };
  if (firstWave && commandWasExecuted(invocation, input.alreadyExecuted ?? [])) {
    void runProgress.finishStep(step.id, 'skipped');
    const satisfied = {
      kind: 'gate.finished',
      gate: step.id,
      command: text,
      outcome: 'satisfied',
      exitCode: null,
      durationMs: 0,
    } satisfies ReleaseProgressBody;
    if (progress) progress.emit(satisfied);
    else console.log(renderReleaseProgress(satisfied));
    return { error: null };
  }
  /* Update in-memory progress and flush asynchronously so disk I/O never serializes a concurrent wave. */
  void runProgress.startStep(step.id);
  try {
    await runStageCommand(invocation);
    void runProgress.finishStep(step.id, 'passed');
    progress?.record({
      kind: 'gate.finished',
      gate: step.id,
      command: text,
      outcome: 'passed',
      exitCode: 0,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return { error: null };
  } catch (error) {
    void runProgress.finishStep(step.id, 'failed');
    const failure = error instanceof Error ? error : new Error('Release gate failed');
    progress?.record({
      kind: 'gate.finished',
      gate: step.id,
      command: text,
      outcome: 'failed',
      exitCode: failure instanceof StageCommandFailed ? failure.exitCode : null,
      durationMs: Math.round(performance.now() - startedAt),
      failure: {
        code: 'gate-failed',
        message: progressText(failure.message.split('\n')[0] ?? failure.message),
        ...(outputCopy ? { output: outputTail(outputCopy) } : {}),
      },
    });
    return { error: failure };
  }
}

function outputTail(file: string): { file: string; from: number; to: number } {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  return { file, from: Math.max(0, size - GATE_FAILURE_TAIL_BYTES), to: size };
}

/**
 * That these gate ids were executed, on this tree, by this process.
 *
 * The artifact receipt used to be built from `gates: string[]` handed in by
 * whoever was packing. Anyone could pass `['release:check']` without running
 * anything and receive a file the receiving node reads as proof — a receipt
 * that was structured, verified against the artifact digest, and evidence of
 * nothing. It is the same mistake as `mode: 'executed'` with an empty list,
 * one layer further out.
 *
 * A value cannot carry authority by its shape, because a shape can be written
 * out by hand. So this one carries it by provenance: the only way to hold one
 * is to have called the function that runs the gates, and `sealed()` is the
 * only reader of the set that says so. An object literal with the right fields
 * is refused, which is exactly the case that used to pass.
 */
export interface ExecutedGateEvidence {
  gates: readonly string[];
  /** The tree the gates ran against, so a receipt cannot be about other bytes. */
  projectRoot: string;
  completedAt: string;
  declarationDigest: string;
  /**
   * The outputs of the release plan the gates ran for and their bytes when the run ended
   * (`gatedOutputsDigest`), or null for a run without a plan. This is what an artifact packs:
   * these outputs, from `projectRoot`, with these bytes — one list, held by the evidence.
   */
  outputs: { readonly names: readonly string[]; readonly digest: string } | null;
}

const ENGINE_ISSUED = new WeakSet<ExecutedGateEvidence>();

/** Capture the declaration that will execute; caller mutation never changes issued proof. */
function captureGateInputs<
  T extends {
    project: ReleaseProject;
    plan?: ComponentReleasePlan | null;
    env?: Record<string, string | undefined>;
    alreadyExecuted?: readonly ExecutedCommandWitness[];
    completedGates?: readonly string[];
    excludedGates?: readonly string[];
  },
>(input: T): T {
  return {
    ...input,
    project: ReleaseProjectSchema.parse(input.project),
    ...(input.plan ? { plan: ComponentReleasePlanSchema.parse(input.plan) } : {}),
    ...(input.env ? { env: { ...input.env } } : {}),
    ...(input.alreadyExecuted ? { alreadyExecuted: [...input.alreadyExecuted] } : {}),
    ...(input.completedGates ? { completedGates: [...input.completedGates] } : {}),
    ...(input.excludedGates ? { excludedGates: [...input.excludedGates] } : {}),
  };
}

export function releaseGateDeclarationDigest(project: ReleaseProject): string {
  return canonicalDigest(project.componentCommands?.gates ?? project.commands.gates);
}

async function seal(
  gates: readonly string[],
  projectRoot: string,
  project: ReleaseProject,
  plan: ComponentReleasePlan | null | undefined,
): Promise<ExecutedGateEvidence> {
  const names = plan ? Object.freeze([...new Set(plan.outputs)].sort()) : null;
  const evidence: ExecutedGateEvidence = Object.freeze({
    gates: Object.freeze([...gates]),
    projectRoot,
    completedAt: new Date().toISOString(),
    declarationDigest: releaseGateDeclarationDigest(project),
    outputs:
      names === null
        ? null
        : Object.freeze({ names, digest: await gatedOutputsDigest(projectRoot, names) }),
  });
  ENGINE_ISSUED.add(evidence);
  return evidence;
}

/** Whether this value was minted by a run of the gates rather than written down. */
export function sealed(evidence: ExecutedGateEvidence): boolean {
  return ENGINE_ISSUED.has(evidence);
}

/**
 * Run the gates and come back with the evidence, not with a list.
 *
 * `runReleaseGateBatches` still answers with ids because most callers only
 * report them. Anything that turns a claim into a durable receipt asks for
 * this instead.
 */
export async function executeReleaseGates(
  input: Omit<
    Parameters<typeof runReleaseGateBatches>[0],
    'alreadyExecuted' | 'completedGates'
  >,
): Promise<ExecutedGateEvidence> {
  if ('alreadyExecuted' in input || 'completedGates' in input) {
    throw new Error(
      'Public gate execution refuses unproven command or prerequisite claims',
    );
  }
  return executeOwnedReleaseGates(input);
}

/** Internal engine continuation; never exposed by the package export map. */
export async function executeOwnedReleaseGates(
  input: Parameters<typeof runReleaseGateBatches>[0],
): Promise<ExecutedGateEvidence> {
  const captured = captureGateInputs(input);
  return await seal(
    await runReleaseGateBatches(captured),
    captured.projectRoot,
    captured.project,
    captured.plan,
  );
}

export async function executeEveryReleaseGate(
  input: Parameters<typeof runEveryReleaseGate>[0],
): Promise<ExecutedGateEvidence> {
  if ('alreadyExecuted' in input || 'completedGates' in input) {
    throw new Error(
      'Public gate execution refuses unproven command or prerequisite claims',
    );
  }
  const captured = captureGateInputs(input);
  return await seal(
    await runEveryReleaseGate(captured),
    captured.projectRoot,
    captured.project,
    null,
  );
}

export async function runReleaseGateBatches(input: {
  project: ReleaseProject;
  projectRoot: string;
  plan?: ComponentReleasePlan | null;
  env?: Record<string, string | undefined>;
  alreadyExecuted?: readonly ExecutedCommandWitness[];
  disableBunAutoInstall?: boolean;
  /**
   * Which half of the gate set to run.
   *
   * Absent keeps the whole set, which is what a project that declares no
   * database-reading gate has anyway. `artifact` runs in prepare; `database`
   * runs once the stages that prepare the database have.
   */
  reading?: 'artifact' | 'database';
  /** Execute only the gates whose declaration belongs to this executor. */
  executing?: 'source' | 'target';
  /** Successful prerequisite ids from the same candidate's earlier execution phase. */
  completedGates?: readonly string[];
}): Promise<string[]> {
  const batches = resolveReleaseGateBatches(
    input.project,
    input.plan,
    input.reading,
    input.executing,
  );
  if (batches.length === 0) return [];
  const selected = new Set(batches.flat().map((step) => step.command));
  const completed = new Set(input.completedGates ?? []);
  for (const [id, command] of Object.entries(
    input.project.componentCommands?.gates ?? {},
  )) {
    if (!selected.has(command)) continue;
    for (const dependency of command.dependsOn) {
      const prerequisite = input.project.componentCommands?.gates[dependency];
      if (prerequisite && selected.has(prerequisite)) continue;
      if (!completed.has(dependency)) {
        throw new Error(
          `Gate ${id} requires completed prerequisite ${dependency} from another phase`,
        );
      }
    }
  }
  await runGateWaves({
    batches,
    projectRoot: input.projectRoot,
    projectId: input.project.id,
    ...(input.env ? { env: input.env } : {}),
    ...(input.alreadyExecuted ? { alreadyExecuted: input.alreadyExecuted } : {}),
    ...(input.disableBunAutoInstall ? { disableBunAutoInstall: true } : {}),
  });
  if (!input.plan) return [FULL_PROJECT_GATE];
  const readSelected = input.reading
    ? partitionReleaseGates(input.project, input.plan)[input.reading]
    : input.plan.gates;
  if (!input.executing) return readSelected;
  const executionSelected = new Set(
    partitionReleaseGatesByExecution(input.project, input.plan)[input.executing],
  );
  return readSelected.filter((id) => executionSelected.has(id));
}

/**
 * Run every gate the project knows, in dependency waves, and return their ids.
 *
 * This is what a transport run executes before it has a plan: the plan is
 * derived later on the same run, and evidence listing every component gate
 * covers whatever the plan selects. A project with a component graph gets its
 * component gates — not the monolithic `commands.gates`, which on a real
 * consumer also builds the applications and may read a database a hosted
 * runner does not have. A project without a graph runs the monolith and earns
 * the `project-gate` sentinel.
 */
export async function runEveryReleaseGate(input: {
  project: ReleaseProject;
  projectRoot: string;
  env?: Record<string, string | undefined>;
  excludedGates?: readonly string[];
  executing?: 'source' | 'target';
  disableBunAutoInstall?: boolean;
}): Promise<string[]> {
  const definitions = input.project.componentCommands?.gates;
  if (!definitions) {
    if (input.excludedGates?.length) {
      throw new Error('A monolithic project gate cannot exclude component gates');
    }
    return runReleaseGateBatches(input);
  }
  const excluded = new Set(input.excludedGates ?? []);
  for (const id of excluded) {
    if (!definitions[id]) throw new Error(`Excluded gate is not declared: ${id}`);
  }
  const selectedDefinitions: Record<string, ReleaseGateCommand> = {};
  for (const [id, definition] of Object.entries(definitions)) {
    if (
      !excluded.has(id) &&
      (!input.executing || (definition.execution ?? 'target') === input.executing)
    )
      selectedDefinitions[id] = definition;
  }
  for (const [id, definition] of Object.entries(selectedDefinitions)) {
    for (const dependency of definition.dependsOn) {
      if (!selectedDefinitions[dependency])
        throw new Error(
          `Gate ${id} requires completed prerequisite ${dependency} from another phase`,
        );
    }
  }
  const idBatches = batchReleaseGates(
    Object.keys(selectedDefinitions),
    selectedDefinitions,
  );
  await runGateWaves({
    batches: idBatches.map((batch) =>
      batch.map((id) => {
        const command = selectedDefinitions[id];
        if (!command) throw new Error(`Component gate command is unavailable: ${id}`);
        return { id, command, dependsOn: command.dependsOn, phase: command.phase };
      }),
    ),
    projectRoot: input.projectRoot,
    projectId: input.project.id,
    ...(input.env ? { env: input.env } : {}),
    ...(input.disableBunAutoInstall ? { disableBunAutoInstall: true } : {}),
  });
  return idBatches.flat();
}
