import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { Pm2TemporaryProcessEvidence } from '../process/pm2-temporary-process-contract.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import {
  assertExactPrevious,
  assertExactTarget,
  defaultSameSkippedInstance,
  distinctSnapshotShas,
  exactBindingSha,
} from './target-binding-handoff-helpers.ts';

export type TargetBindingTrafficGeneration =
  | 'previous'
  | 'candidate'
  | 'final'
  | 'unknown';

export interface TargetBindingHandoffContext {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  /** Canonically sorted distinct SHAs in the previously serving process set. */
  previousShas: readonly string[];
  targetSha: string;
  candidateSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  finalSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  restoredPreviousSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
}

export interface TargetBindingHandoffCapabilities<
  TContext extends TargetBindingHandoffContext,
> {
  startCandidate(context: TContext): Promise<void>;
  inspectCandidate(context: TContext): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertCandidateReady(context: TContext): Promise<void>;
  warmCandidate?(context: TContext): Promise<void>;
  switchTrafficToCandidate(context: TContext): Promise<void>;
  observeTraffic(context: TContext): Promise<TargetBindingTrafficGeneration>;
  assertServing(
    context: TContext,
    generation: 'previous' | 'candidate' | 'final',
  ): Promise<void>;
  stopPrevious(context: TContext): Promise<void>;
  restorePrevious(context: TContext): Promise<void>;
  inspectPrevious(context: TContext): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertPreviousReady(context: TContext): Promise<void>;
  /** Optional hook run before `beforeCandidateStart` (for example installing units and log policies). */
  prepareFinal?(context: TContext): Promise<void>;
  startFinal(context: TContext): Promise<void>;
  inspectFinal(context: TContext): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertFinalReady(context: TContext): Promise<void>;
  warmFinal?(context: TContext): Promise<void>;
  switchTrafficToFinal(context: TContext): Promise<void>;
  restoreTraffic(context: TContext): Promise<void>;
  cleanupCandidate(context: TContext): Promise<void>;
  cleanupFinal(context: TContext): Promise<void>;
}

export interface TargetBindingTemporaryTracker {
  observe(stage: 'before-start' | 'active' | 'before-cleanup' | 'retired'): Promise<void>;
  evidence(): Pm2TemporaryProcessEvidence;
}

export interface TargetBindingHandoffOptions<
  TContext extends TargetBindingHandoffContext,
> {
  supervisorLabel: 'PM2' | 'systemd';
  createContext(base: TargetBindingHandoffContext): TContext;
  sameSkippedInstance?: (
    previous: ReleaseProcessSnapshot,
    current: ReleaseProcessSnapshot,
  ) => boolean;
  assertFinalSnapshots?: (
    input: ReleaseProcessActivationInput,
    snapshots: Record<string, ReleaseProcessSnapshot>,
  ) => Record<string, ReleaseProcessSnapshot>;
  createTemporaryTracker?: (
    context: () => TContext,
  ) => TargetBindingTemporaryTracker | undefined;
}

interface HandoffRunState<TContext extends TargetBindingHandoffContext> {
  readonly activation: ReleaseProcessActivationInput;
  readonly context: () => TContext;
  readonly temporary: TargetBindingTemporaryTracker | undefined;
  readonly trafficSwitches: Array<{
    generation: 'candidate' | 'final';
    observedAt: string;
  }>;
  readonly oldProcessStops: Record<string, string>;
  candidateSnapshots: Record<string, ReleaseProcessSnapshot>;
  finalSnapshots: Record<string, ReleaseProcessSnapshot>;
  restoredPreviousSnapshots: Record<string, ReleaseProcessSnapshot>;
  candidateStarted: boolean;
  cleanupCandidateAttempted: boolean;
  finalStarted: boolean;
  previousStopped: boolean;
  currentSwitched: boolean;
  targetReadyAt: string | null;
}

async function retireCandidate<TContext extends TargetBindingHandoffContext>(
  state: HandoffRunState<TContext>,
  capabilities: TargetBindingHandoffCapabilities<TContext>,
): Promise<unknown[]> {
  state.cleanupCandidateAttempted = true;
  const unread: unknown[] = [];
  await state.temporary?.observe('before-cleanup').catch((error) => unread.push(error));
  await capabilities.cleanupCandidate(state.context());
  await state.temporary?.observe('retired').catch((error) => unread.push(error));
  return unread;
}

async function recoverTargetBindingHandoff<TContext extends TargetBindingHandoffContext>(
  state: HandoffRunState<TContext>,
  capabilities: TargetBindingHandoffCapabilities<TContext>,
  options: TargetBindingHandoffOptions<TContext>,
  error: unknown,
): Promise<never> {
  const { activation } = state;
  let servingGeneration: TargetBindingTrafficGeneration = 'unknown';
  const recoveryErrors: unknown[] = [];
  try {
    servingGeneration = await capabilities.observeTraffic(state.context());
    if (
      (servingGeneration === 'candidate' || servingGeneration === 'final') &&
      !state.trafficSwitches.some(({ generation }) => generation === servingGeneration)
    ) {
      state.trafficSwitches.push({
        generation: servingGeneration,
        observedAt: new Date().toISOString(),
      });
    }
  } catch (recoveryError) {
    recoveryErrors.push(recoveryError);
  }
  if (state.previousStopped) {
    if (
      servingGeneration === 'final' &&
      state.candidateStarted &&
      !state.cleanupCandidateAttempted
    ) {
      try {
        await capabilities.switchTrafficToCandidate(state.context());
        const backOnCandidate = await capabilities.observeTraffic(state.context());
        if (backOnCandidate === 'candidate') {
          servingGeneration = 'candidate';
        }
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (state.currentSwitched) {
      try {
        if (!activation.restoreCurrent) {
          throw new Error('Release engine supplied no current-link restore capability');
        }
        await activation.restoreCurrent();
        state.currentSwitched = false;
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (state.finalStarted) {
      state.finalStarted = false;
      try {
        await capabilities.cleanupFinal(state.context());
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    try {
      await capabilities.restorePrevious(state.context());
      state.restoredPreviousSnapshots = await capabilities.inspectPrevious(
        state.context(),
      );
      assertExactPrevious(activation, state.restoredPreviousSnapshots);
      await capabilities.assertPreviousReady(state.context());
      await capabilities.restoreTraffic(state.context());
      servingGeneration = await capabilities.observeTraffic(state.context());
      if (servingGeneration !== 'previous') {
        throw new Error('Traffic router did not restore the previous serving set');
      }
    } catch (recoveryError) {
      servingGeneration = 'unknown';
      recoveryErrors.push(recoveryError);
    }
  }
  if (!state.previousStopped && servingGeneration !== 'previous') {
    try {
      await capabilities.restoreTraffic(state.context());
      servingGeneration = await capabilities.observeTraffic(state.context());
    } catch (recoveryError) {
      servingGeneration = 'unknown';
      recoveryErrors.push(recoveryError);
    }
  }
  if (servingGeneration === 'previous') {
    try {
      await capabilities.assertServing(state.context(), 'previous');
      if (state.currentSwitched) {
        if (!activation.restoreCurrent) {
          throw new Error('Release engine supplied no current-link restore capability');
        }
        await activation.restoreCurrent();
        state.currentSwitched = false;
      }
    } catch (recoveryError) {
      servingGeneration = 'unknown';
      recoveryErrors.push(recoveryError);
    }
  }
  if (!state.previousStopped && servingGeneration === 'previous' && state.finalStarted) {
    try {
      await capabilities.cleanupFinal(state.context());
    } catch (recoveryError) {
      recoveryErrors.push(recoveryError);
    }
  }
  if (servingGeneration === 'previous' && state.candidateStarted) {
    try {
      recoveryErrors.push(...(await retireCandidate(state, capabilities)));
    } catch (recoveryError) {
      recoveryErrors.push(recoveryError);
    }
  }
  const reportedServingGeneration =
    servingGeneration === 'previous'
      ? 'previous'
      : servingGeneration === 'candidate' || servingGeneration === 'final'
        ? 'target'
        : 'unknown';
  throw new ProcessActivationFailure(
    recoveryErrors.length === 0
      ? `${options.supervisorLabel} target-binding handoff failed; previous generation restored`
      : `${options.supervisorLabel} target-binding handoff failed; recovery was incomplete`,
    {
      actions: activation.actions,
      after:
        reportedServingGeneration === 'previous'
          ? Object.keys(state.restoredPreviousSnapshots).length > 0
            ? state.restoredPreviousSnapshots
            : activation.before
          : servingGeneration === 'final'
            ? state.finalSnapshots
            : servingGeneration === 'candidate'
              ? state.candidateSnapshots
              : {},
      observation: reportedServingGeneration === 'unknown' ? 'unknown' : 'complete',
      servingGeneration: reportedServingGeneration,
      interruptionMs: null,
      ...(state.temporary ? { temporaryProcesses: state.temporary.evidence() } : {}),
      timeline: {
        targetReadyAt: state.targetReadyAt,
        trafficSwitches: state.trafficSwitches,
        oldProcessStops: state.oldProcessStops,
      },
    },
    { cause: new AggregateError([error, ...recoveryErrors]) },
  );
}

/**
 * Shared supervisor-agnostic target-binding handoff state machine.
 *
 * Owns lifecycle ordering (`old-serving -> target-starting -> target-ready -> traffic-switched ->
 * old-stopped`), exact-target / exact-previous proof, `sameRelease` current-link handling, and
 * transactional recovery on any failure.
 */
export async function executeTargetBindingHandoff<
  TContext extends TargetBindingHandoffContext,
>(
  process: ReleaseProcessContext,
  activation: ReleaseProcessActivationInput,
  capabilities: TargetBindingHandoffCapabilities<TContext>,
  options: TargetBindingHandoffOptions<TContext>,
): Promise<ProcessActivationResult> {
  const previousShas = distinctSnapshotShas(
    'Previous process serving set',
    activation.before,
  );
  const targetSha = exactBindingSha(activation);
  const sameSkipped = options.sameSkippedInstance ?? defaultSameSkippedInstance;
  const activeState: HandoffRunState<TContext> = {
    activation,
    context: () =>
      options.createContext({
        process,
        activation,
        previousShas,
        targetSha,
        candidateSnapshots: activeState.candidateSnapshots,
        finalSnapshots: activeState.finalSnapshots,
        restoredPreviousSnapshots: activeState.restoredPreviousSnapshots,
      }),
    temporary: undefined,
    trafficSwitches: [],
    oldProcessStops: {},
    candidateSnapshots: {},
    finalSnapshots: {},
    restoredPreviousSnapshots: {},
    candidateStarted: false,
    cleanupCandidateAttempted: false,
    finalStarted: false,
    previousStopped: false,
    currentSwitched: false,
    targetReadyAt: null,
  };
  const temporary = options.createTemporaryTracker?.(activeState.context);
  const runState: HandoffRunState<TContext> = temporary
    ? Object.assign(activeState, { temporary })
    : activeState;

  try {
    await runState.temporary?.observe('before-start');
    runState.candidateStarted = true;
    await capabilities.startCandidate(runState.context());
    await runState.temporary?.observe('active');
    runState.candidateSnapshots = await capabilities.inspectCandidate(runState.context());
    assertExactTarget(activation, runState.candidateSnapshots, sameSkipped);
    await capabilities.assertCandidateReady(runState.context());
    await capabilities.warmCandidate?.(runState.context());
    runState.targetReadyAt = new Date().toISOString();
    await capabilities.switchTrafficToCandidate(runState.context());
    if ((await capabilities.observeTraffic(runState.context())) !== 'candidate') {
      throw new Error('Traffic router did not bind the candidate generation');
    }
    await capabilities.assertServing(runState.context(), 'candidate');
    runState.trafficSwitches.push({
      generation: 'candidate',
      observedAt: new Date().toISOString(),
    });
    if (!activation.sameRelease) {
      await activation.switchCurrent();
      runState.currentSwitched = true;
    }
    runState.previousStopped = true;
    await capabilities.stopPrevious(runState.context());
    const previousStoppedAt = new Date().toISOString();
    const mutatedNames = Object.entries(activation.actions)
      .filter(([, action]) => action !== 'skip')
      .map(([name]) => name)
      .sort();
    for (const name of mutatedNames) {
      if (activation.before[name] !== undefined) {
        runState.oldProcessStops[name] = previousStoppedAt;
      }
    }
    if (capabilities.prepareFinal) {
      runState.finalStarted = true;
      await capabilities.prepareFinal(runState.context());
    }
    if (mutatedNames.length > 0) {
      await activation.beforeCandidateStart?.(mutatedNames);
    }
    runState.finalStarted = true;
    await capabilities.startFinal(runState.context());
    const inspectedFinal = await capabilities.inspectFinal(runState.context());
    assertExactTarget(activation, inspectedFinal, sameSkipped);
    runState.finalSnapshots = options.assertFinalSnapshots
      ? options.assertFinalSnapshots(activation, inspectedFinal)
      : inspectedFinal;
    await capabilities.assertFinalReady(runState.context());
    await capabilities.warmFinal?.(runState.context());
    await capabilities.switchTrafficToFinal(runState.context());
    if ((await capabilities.observeTraffic(runState.context())) !== 'final') {
      throw new Error('Traffic router did not bind the final canonical generation');
    }
    await capabilities.assertServing(runState.context(), 'final');
    runState.trafficSwitches.push({
      generation: 'final',
      observedAt: new Date().toISOString(),
    });
    for (const unread of await retireCandidate(runState, capabilities)) {
      console.error(
        `⚠ temporary ${options.supervisorLabel} evidence is unavailable: ${unread instanceof Error ? unread.message : String(unread)}`,
      );
    }
    return {
      actions: activation.actions,
      after: runState.finalSnapshots,
      observation: 'complete',
      servingGeneration: 'target',
      interruptionMs: 0,
      ...(runState.temporary
        ? { temporaryProcesses: runState.temporary.evidence() }
        : {}),
      timeline: {
        targetReadyAt: runState.targetReadyAt,
        trafficSwitches: runState.trafficSwitches,
        oldProcessStops: runState.oldProcessStops,
      },
      handoff: {
        mode: 'target-binding',
        previousShas,
        targetSha,
        states: [
          'old-serving',
          'target-starting',
          'target-ready',
          'traffic-switched',
          'old-stopped',
        ],
      },
    };
  } catch (error) {
    return await recoverTargetBindingHandoff(runState, capabilities, options, error);
  }
}
