import { statSync } from 'node:fs';
import { openRunProgress, type RunProgressSession } from '../../../src/run-progress.ts';
import type { LocalMemoryAdmissionMode } from '../build/local-memory-admission-mode.ts';
import { declaredStageConcurrency } from '../build/stage-concurrency.ts';
import type { ReleaseGateStep } from '../contract/commands.ts';
import { resolveReleaseCommand } from '../contract/environment.ts';
import {
  canonicalExistingPath,
  clearedRetiredHandoffEnvironment,
  RETIRED_DEPLOYMENT_HANDOFF_ENV,
  RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV,
} from '../deployment/retired-handoff.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  StageCommandFailed,
  type StageOperatorInput,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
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
import {
  type CommandMemoryPeaks,
  sampleCommandMemoryPeaks,
} from '../system/command-memory-peaks.ts';
import type { GateMeasurement } from './gate-measurement-contract.ts';
import { recordGateMeasurement } from './gate-measurements.ts';

/** A step of the gates said without a stream to put it in; what a person has no use for says nothing. */
function sayProgress(event: Parameters<typeof renderReleaseProgress>[0]): void {
  const line = renderReleaseProgress(event);
  if (line !== null) operatorLine(line);
}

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
export async function runGateWaves(input: {
  batches: ReleaseGateStep[][];
  projectRoot: string;
  projectId?: string;
  env?: Record<string, string | undefined>;
  alreadyExecuted?: readonly ExecutedCommandWitness[];
  disableBunAutoInstall?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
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
  const hasExplicitHandoff =
    typeof input.env?.[RETIRED_DEPLOYMENT_HANDOFF_ENV] === 'string' &&
    input.env[RETIRED_DEPLOYMENT_HANDOFF_ENV].trim().length > 0;
  const scopedHandoffRoot =
    hasExplicitHandoff &&
    input.env?.[RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV] === undefined
      ? await canonicalExistingPath(input.projectRoot)
      : undefined;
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
  const peaks = sampleCommandMemoryPeaks();
  let preparing = waiting.filter((gate) => gate.step.phase === 'prepare').length;
  let running = 0;
  const settled = Promise.withResolvers<void>();

  const failedWave = (): number | null =>
    failures.length ? Math.min(...failures.map((failure) => failure.wave)) : null;
  const ready = (gate: ScheduledGate): boolean => {
    if (input.signal?.aborted) return false;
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
    else sayProgress(started);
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
      void runGate(
        gate.step,
        gate.wave === 0,
        input,
        progress,
        runProgress,
        scopedHandoffRoot,
        peaks,
      ).then(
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
    await peaks.finish();
    await runProgress.finish('failed', failures[0]?.stepId ?? null);
    throw error;
  }
  await peaks.finish();
  const stopAfter = failedWave();
  const independentFailures =
    input.signal?.aborted === true
      ? failures.filter((failure) => failure.error !== input.signal?.reason)
      : failures;
  if (input.signal?.aborted && independentFailures.length === 0) {
    for (const [wave, report] of waves.entries()) {
      if (report.remaining > 0) report.failed = true;
      reportWaveFinished(wave);
    }
    await runProgress.finish(
      'failed',
      failures[0]?.stepId ?? waiting[0]?.step.id ?? null,
    );
    throw input.signal.reason;
  }
  if (stopAfter !== null) {
    /* Every wave that began is closed: one a failure kept from finishing did not pass. */
    for (const [wave, report] of waves.entries()) {
      if (report.remaining > 0) report.failed = true;
      reportWaveFinished(wave);
    }
    const orderedFailures = independentFailures.toSorted(
      (left, right) => left.wave - right.wave,
    );
    const earliestWave = orderedFailures[0]?.wave ?? stopAfter;
    await runProgress.finish('failed', orderedFailures[0]?.stepId ?? null);
    throw new AggregateError(
      orderedFailures.map((failure) => failure.error),
      describeWaveFailure(earliestWave, orderedFailures),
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

/**
 * The refusal names every gate that failed and the first line of what it said: a wave of a dozen
 * gates run together reported only `Release gate wave 3 failed`, and the gate's own output, printed
 * among eleven others, ended with a green test summary, so the reader could not tell which failed.
 */
function describeWaveFailure(
  earliestWave: number,
  failures: readonly { stepId: string; error: Error }[],
): string {
  const named = failures.map(
    (failure) => `${failure.stepId}: ${failure.error.message.split('\n')[0] ?? ''}`,
  );
  return `Release gate wave ${earliestWave + 1} failed: ${named.join('; ')}`;
}

async function runGate(
  step: ReleaseGateStep,
  firstWave: boolean,
  input: Parameters<typeof runGateWaves>[0],
  progress: ReleaseProgress | null,
  runProgress: RunProgressSession,
  scopedHandoffRoot: string | undefined,
  peaks: CommandMemoryPeaks,
): Promise<{ error: Error | null }> {
  const { command } = step;
  const text = progressText(`${command.executable} ${command.args.join(' ')}`);
  const startedAt = performance.now();
  let leaderStartedAt: number | null = null;
  let admission: LocalMemoryAdmissionMode | null = null;
  /* What the gate spent, split into its wait and its work; said in `gate.finished` and kept for the receipt. */
  const measured = (outcome: 'passed' | 'failed') => {
    const finishedAt = performance.now();
    const ran = leaderStartedAt ?? finishedAt;
    const measurement: GateMeasurement = {
      gate: step.id,
      outcome,
      queuedMs: Math.round(ran - startedAt),
      runMs: Math.round(finishedAt - ran),
      admission,
      peakRssBytes: peaks.untrack(step.id)?.peakBytes ?? null,
    };
    recordGateMeasurement(measurement);
    return {
      durationMs: Math.round(finishedAt - startedAt),
      queuedMs: measurement.queuedMs,
      admission: measurement.admission,
      peakRssBytes: measurement.peakRssBytes,
    };
  };
  const outputCopy = progress?.gateOutputFile(step.id);
  const childProgress = runProgress.childEnvironment();
  const gateEnv: Record<string, string | undefined> = {
    ...clearedRetiredHandoffEnvironment(),
    ...(input.env ?? {}),
    ...(scopedHandoffRoot !== undefined
      ? { [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: scopedHandoffRoot }
      : {}),
    ...(step.retiredHandoff === 'omit' ? clearedRetiredHandoffEnvironment() : {}),
    ...childProgress,
  };
  const invocation: StageOperatorInput = {
    ...resolveReleaseCommand(input.projectRoot, command),
    env: gateEnv,
    ...(input.disableBunAutoInstall ? { disableBunAutoInstall: true } : {}),
    ...(input.disableBunAutoInstall ? { preserveFailureOutput: true } : {}),
    ...(outputCopy ? { outputCopy } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    onLocalAdmission: ({ mode }) => {
      admission = mode;
    },
    onLeaderStarted: (pid) => {
      leaderStartedAt = performance.now();
      peaks.track(step.id, pid);
    },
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
    else sayProgress(satisfied);
    return { error: null };
  }
  /* Update in-memory progress and flush asynchronously so disk I/O never serializes a concurrent wave. */
  void runProgress.startStep(step.id);
  try {
    await runStageCommand(invocation);
    void runProgress.finishStep(step.id, 'passed');
    const spent = measured('passed');
    progress?.record({
      kind: 'gate.finished',
      gate: step.id,
      command: text,
      outcome: 'passed',
      exitCode: 0,
      ...spent,
    });
    return { error: null };
  } catch (error) {
    void runProgress.finishStep(step.id, 'failed');
    const failure = error instanceof Error ? error : new Error('Release gate failed');
    const spent = measured('failed');
    progress?.record({
      kind: 'gate.finished',
      gate: step.id,
      command: text,
      outcome: 'failed',
      exitCode: failure instanceof StageCommandFailed ? failure.exitCode : null,
      ...spent,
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
