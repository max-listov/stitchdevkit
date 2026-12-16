import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
  type ProcessActivationTimeline,
} from '../process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  assertExactPrevious,
  assertExactTarget,
  defaultSameSkippedInstance,
  distinctSnapshotShas,
  exactBindingSha,
} from './target-binding-handoff-helpers.ts';

type TargetBindingTrafficGeneration = 'previous' | 'candidate' | 'final' | 'unknown';

interface TargetBindingHandoffContext {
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
  /** Stops the previous processes that hand off through the candidate, naming each as it stops. */
  stopPrevious(context: TContext, stopped: (name: string) => void): Promise<void>;
  /**
   * The processes the router cannot overlap (`deferredCandidateProcesses`), restarted in place
   * after `stopPrevious` and before `startFinal`: what holds their traffic holds it around their own
   * stop, start and readiness only, and they mark their own log boundary (`beforeCandidateStart`).
   * Names each process as it stops.
   */
  restartDeferred?(context: TContext, stopped: (name: string) => void): Promise<void>;
  restorePrevious(context: TContext): Promise<void>;
  inspectPrevious(context: TContext): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertPreviousReady(context: TContext): Promise<void>;
  /** Optional hook run before the previous generation stops (installing units and log policies). */
  prepareFinal?(context: TContext): Promise<void>;
  startFinal(context: TContext): Promise<void>;
  inspectFinal(context: TContext): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertFinalReady(context: TContext): Promise<void>;
  warmFinal?(context: TContext): Promise<void>;
  switchTrafficToFinal(context: TContext): Promise<void>;
  restoreTraffic(context: TContext): Promise<void>;
  cleanupCandidate(context: TContext): Promise<void>;
  cleanupFinal(context: TContext): Promise<void>;
  /**
   * The services a traffic switch moved to `generation`, with what each one's drain did; absent
   * for a router that moves traffic without a switch, whose timeline names no service.
   */
  switchedServices?(
    generation: 'candidate' | 'final',
  ): readonly TrafficSwitchServiceMove[];
  /** Single-instance services held under traffic switch pause during this handoff. */
  pausedServices?(): readonly TrafficSwitchServicePause[];
}

type TrafficSwitchServiceMove = NonNullable<
  ProcessActivationTimeline['trafficSwitches'][number]['services']
>[number];

type TrafficSwitchServicePause = NonNullable<
  ProcessActivationTimeline['trafficPauses']
>[number];

/** One switch of the timeline, with the services it moved when the router names them. */
function trafficSwitch(
  generation: 'candidate' | 'final',
  capabilities: Pick<TargetBindingHandoffCapabilities<never>, 'switchedServices'>,
): ProcessActivationTimeline['trafficSwitches'][number] {
  const services = capabilities.switchedServices?.(generation);
  return {
    generation,
    observedAt: new Date().toISOString(),
    ...(services ? { services: [...services] } : {}),
  };
}

interface TargetBindingHandoffOptions<TContext extends TargetBindingHandoffContext> {
  supervisorLabel: 'systemd';
  createContext(base: TargetBindingHandoffContext): TContext;
  sameSkippedInstance?: (
    previous: ReleaseProcessSnapshot,
    current: ReleaseProcessSnapshot,
  ) => boolean;
  assertFinalSnapshots?: (
    input: ReleaseProcessActivationInput,
    snapshots: Record<string, ReleaseProcessSnapshot>,
  ) => Record<string, ReleaseProcessSnapshot>;
  /** Single-instance processes held under switch pause instead of running a standby candidate. */
  deferredCandidateProcesses?: ReadonlySet<string>;
}

interface HandoffRunState<TContext extends TargetBindingHandoffContext> {
  readonly activation: ReleaseProcessActivationInput;
  readonly context: () => TContext;
  readonly trafficSwitches: ProcessActivationTimeline['trafficSwitches'];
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
): Promise<void> {
  state.cleanupCandidateAttempted = true;
  await capabilities.cleanupCandidate(state.context());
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
      state.trafficSwitches.push(trafficSwitch(servingGeneration, capabilities));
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
      await retireCandidate(state, capabilities);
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
      timeline: {
        targetReadyAt: state.targetReadyAt,
        trafficSwitches: state.trafficSwitches,
        ...(capabilities.pausedServices && capabilities.pausedServices().length > 0
          ? { trafficPauses: [...capabilities.pausedServices()] }
          : {}),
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
 * transactional recovery on any failure. The final generation is prepared (`prepareFinal`) before
 * the previous one stops, so nothing a held pause would wait for runs between a stop and its start.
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
  const runState: HandoffRunState<TContext> = {
    activation,
    context: () =>
      options.createContext({
        process,
        activation,
        previousShas,
        targetSha,
        candidateSnapshots: runState.candidateSnapshots,
        finalSnapshots: runState.finalSnapshots,
        restoredPreviousSnapshots: runState.restoredPreviousSnapshots,
      }),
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

  try {
    runState.candidateStarted = true;
    await capabilities.startCandidate(runState.context());
    runState.candidateSnapshots = await capabilities.inspectCandidate(runState.context());
    assertExactTarget(
      activation,
      runState.candidateSnapshots,
      sameSkipped,
      options.deferredCandidateProcesses,
    );
    await capabilities.assertCandidateReady(runState.context());
    await capabilities.warmCandidate?.(runState.context());
    runState.targetReadyAt = new Date().toISOString();
    await capabilities.switchTrafficToCandidate(runState.context());
    if ((await capabilities.observeTraffic(runState.context())) !== 'candidate') {
      throw new Error('Traffic router did not bind the candidate generation');
    }
    await capabilities.assertServing(runState.context(), 'candidate');
    runState.trafficSwitches.push(trafficSwitch('candidate', capabilities));
    if (!activation.sameRelease) {
      await activation.switchCurrent();
      runState.currentSwitched = true;
    }
    if (capabilities.prepareFinal) {
      runState.finalStarted = true;
      await capabilities.prepareFinal(runState.context());
    }
    const stopped = (name: string) => {
      runState.oldProcessStops[name] = new Date().toISOString();
    };
    runState.previousStopped = true;
    await capabilities.stopPrevious(runState.context(), stopped);
    if (capabilities.restartDeferred) {
      runState.finalStarted = true;
      await capabilities.restartDeferred(runState.context(), stopped);
    }
    const startingNames = Object.entries(activation.actions)
      .filter(
        ([name, action]) =>
          action !== 'skip' &&
          !(
            capabilities.restartDeferred && options.deferredCandidateProcesses?.has(name)
          ),
      )
      .map(([name]) => name)
      .sort();
    if (startingNames.length > 0) {
      await activation.beforeCandidateStart?.(startingNames);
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
    runState.trafficSwitches.push(trafficSwitch('final', capabilities));
    /*
     * Final is already serving and previous is stopped. A failure retiring the standby candidate
     * must never trigger recovery or stop the live final generation: report it separately instead.
     */
    let cleanupFailure: string | undefined;
    try {
      await retireCandidate(runState, capabilities);
    } catch (cleanupError) {
      cleanupFailure = describeFailure(cleanupError).slice(0, 512);
      console.warn(
        `warning: standby candidate cleanup failed while final generation is serving: ${cleanupFailure}`,
      );
    }
    const trafficPauses = capabilities.pausedServices?.();
    return {
      actions: activation.actions,
      after: runState.finalSnapshots,
      observation: 'complete',
      servingGeneration: 'target',
      interruptionMs: null,
      ...(cleanupFailure ? { cleanupFailure } : {}),
      timeline: {
        targetReadyAt: runState.targetReadyAt,
        trafficSwitches: runState.trafficSwitches,
        ...(trafficPauses && trafficPauses.length > 0
          ? { trafficPauses: [...trafficPauses] }
          : {}),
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
