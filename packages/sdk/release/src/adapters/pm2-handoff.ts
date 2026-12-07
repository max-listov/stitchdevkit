import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { Pm2TemporaryProcessCapabilities } from '../process/pm2-temporary-process-contract.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import { createPm2TemporaryProcessTracker } from './pm2-handoff-temporary.ts';
import { executeTargetBindingHandoff } from './target-binding-handoff.ts';

export type Pm2TrafficGeneration = 'previous' | 'candidate' | 'final' | 'unknown';

export interface Pm2TargetBindingHandoffContext {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  /** Canonically sorted distinct SHAs in the previously serving process set. */
  previousShas: readonly string[];
  targetSha: string;
  candidateSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  finalSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  restoredPreviousSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
}

/**
 * Infrastructure capabilities that DevKit cannot infer from PM2 alone.
 *
 * Generation names, ports and the traffic router remain project configuration.
 * DevKit owns the lifecycle ordering, exact-target proof and recovery semantics.
 */
export interface Pm2TargetBindingHandoffCapabilities {
  /** Explicit instrumentation of the physical registrations created by this adapter. */
  temporaryProcesses?: Pm2TemporaryProcessCapabilities<Pm2TargetBindingHandoffContext>;
  startCandidate(context: Pm2TargetBindingHandoffContext): Promise<void>;
  inspectCandidate(
    context: Pm2TargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertCandidateReady(context: Pm2TargetBindingHandoffContext): Promise<void>;
  /** Optional project-owned cache/JIT warmup. Always runs before traffic switch. */
  warmCandidate?(context: Pm2TargetBindingHandoffContext): Promise<void>;
  switchTrafficToCandidate(context: Pm2TargetBindingHandoffContext): Promise<void>;
  observeTraffic(context: Pm2TargetBindingHandoffContext): Promise<Pm2TrafficGeneration>;
  assertServing(
    context: Pm2TargetBindingHandoffContext,
    generation: 'previous' | 'candidate' | 'final',
  ): Promise<void>;
  stopPrevious(context: Pm2TargetBindingHandoffContext): Promise<void>;
  /** Recreate the exact previous canonical registrations after they were stopped. */
  restorePrevious(context: Pm2TargetBindingHandoffContext): Promise<void>;
  inspectPrevious(
    context: Pm2TargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertPreviousReady(context: Pm2TargetBindingHandoffContext): Promise<void>;
  /** Start the declared canonical PM2 registration while candidate traffic continues. */
  startFinal(context: Pm2TargetBindingHandoffContext): Promise<void>;
  inspectFinal(
    context: Pm2TargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertFinalReady(context: Pm2TargetBindingHandoffContext): Promise<void>;
  warmFinal?(context: Pm2TargetBindingHandoffContext): Promise<void>;
  switchTrafficToFinal(context: Pm2TargetBindingHandoffContext): Promise<void>;
  restoreTraffic(context: Pm2TargetBindingHandoffContext): Promise<void>;
  cleanupCandidate(context: Pm2TargetBindingHandoffContext): Promise<void>;
  cleanupFinal(context: Pm2TargetBindingHandoffContext): Promise<void>;
}

/**
 * Build the strict callback accepted by `createPm2Supervisor`.
 *
 * The callback is deliberately orchestration, not a PM2 command generator: PM2
 * cannot reveal generation ports or atomically switch an external traffic router.
 */
export function createPm2TargetBindingHandoff(
  capabilities: Pm2TargetBindingHandoffCapabilities,
): (
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
) => Promise<ProcessActivationResult> {
  return async (process, activation) =>
    executeTargetBindingHandoff<Pm2TargetBindingHandoffContext>(
      process,
      activation,
      capabilities,
      {
        supervisorLabel: 'PM2',
        createContext: (base) => base,
        createTemporaryTracker: (context) => {
          const tempCaps = capabilities.temporaryProcesses;
          if (!tempCaps) return undefined;
          if (!activation.checkpoint) {
            throw new Error('temporary-pm2-checkpoint-unavailable');
          }
          const tracker = createPm2TemporaryProcessTracker({
            process,
            activation,
            capabilities: tempCaps,
            context,
            checkpoint: async () => {
              await activation.checkpoint?.({
                actions: activation.actions,
                after: activation.before,
                observation: 'unknown',
                temporaryProcesses: tracker.evidence(),
              });
            },
          });
          return tracker;
        },
      },
    );
}
