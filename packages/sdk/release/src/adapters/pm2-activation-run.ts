import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type {
  ProcessActivationOperationTiming,
  ProcessActivationProgress,
} from '../process/process-activation-stop.ts';
import type { ProcessPredecessorStopTimeout } from '../process/process-activation-stop-timeout.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import type { Pm2SupervisorConfig } from './pm2.ts';
import type { Pm2App } from './pm2-definition.ts';
import type { preparePm2WireServices } from './pm2-wire-services.ts';

/**
 * One PM2 activation while its stages run.
 *
 * The stages share what a failure has to report — how far the activation got and
 * how long each step took — and the Wire preparation the failure has to undo.
 * Everything else a stage needs is an argument, so what it reads from an earlier
 * stage is named in its signature.
 */
export interface Pm2ActivationRun {
  readonly context: ReleaseProcessContext;
  readonly input: ReleaseProcessActivationInput;
  readonly config: Pm2SupervisorConfig;
  readonly progress: ProcessActivationProgress;
  readonly operations: ProcessActivationOperationTiming[];
  readonly predecessorStopTimeouts: ProcessPredecessorStopTimeout[];
  wire: Awaited<ReturnType<typeof preparePm2WireServices>>;
  /** Set when the first predecessor stops and the binding changes: the interruption an operator sees. */
  interruptionStartedAt: number | null;
}

/** What the registry and the processes looked like before anything was changed. */
export interface Pm2PriorState {
  readonly apps: Pm2App[];
  readonly appByName: Map<string, Pm2App>;
  readonly currentSnapshots: Record<string, ReleaseProcessSnapshot>;
  readonly targetBindingChange: boolean;
}

export function openPm2ActivationRun(
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  config: Pm2SupervisorConfig,
): Pm2ActivationRun {
  return {
    context,
    input,
    config,
    progress: {
      predecessorStop: 'not-attempted',
      candidateStart: 'not-attempted',
      currentSwitch: 'not-attempted',
      activationCompleted: false,
    },
    operations: [],
    predecessorStopTimeouts: [],
    wire: null,
    interruptionStartedAt: null,
  };
}
