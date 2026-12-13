import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../../contract/adapters.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../../process/process-activation.ts';
import type {
  ProcessPredecessorRetirement,
  ProcessStopEvidence,
} from '../../process/process-activation-stop.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import type { ReleaseLayout } from '../layout.ts';
import { recordEngineEvidence } from '../stage-log.ts';
import { measureStageOperation } from '../stage-operations.ts';
import {
  type PredecessorPm2Handoff,
  stopPredecessorPm2Processes,
} from './supervisor-handoff.ts';
import {
  type PredecessorWireBindings,
  withdrawPredecessorWireBindings,
} from './supervisor-handoff-wire.ts';

/**
 * A predecessor handoff that stopped legacy processes so the target supervisor could start,
 * held open until verification settles: a verified release forgets the predecessor; a failed
 * verification undoes the target activation and restores the predecessor.
 */
export interface PendingPredecessorHandoff {
  readonly names: readonly string[];
  /** Whether the target supervisor registered an undo for its completed activation. */
  readonly canUndoTargetActivation: boolean;
  /** The release passed verification: remove the stopped predecessor and update its saved state. */
  forget(): Promise<void>;
  /**
   * Verification failed before publication: undo the target activation, then restore the stopped
   * predecessor processes and their Wire bindings. Throws if any step fails.
   */
  restore(): Promise<void>;
}

/** Supervisor retirement is part of activation, so a failure before target start is also checkpointed. */
export async function activateSupervisorWithHandoff(input: {
  context: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  activeLayout: ReleaseLayout | null;
  /**
   * Hold predecessor retirement open until post-activation verification settles. When omitted
   * (direct activation callers without an outer verification stage), retirement runs immediately.
   */
  onPendingHandoff?: (handoff: PendingPredecessorHandoff) => void;
}): Promise<ProcessActivationResult> {
  const started = Date.now();
  let issuedAt: number | undefined;
  let issuedNames: readonly string[] = [];
  let targetCalled = false;
  const retirement = (
    commandCompleted: boolean,
  ): ProcessPredecessorRetirement | undefined =>
    issuedNames.length
      ? {
          supervisor: 'pm2',
          commandCompleted,
          stops: issuedNames.map((name) => ({
            name,
            wave: 0,
            pid: null,
            startedAt: new Date(issuedAt ?? started).toISOString(),
            completedAt: new Date().toISOString(),
            exitCode: null,
            signal: null,
            status: 'unverified',
            commandIssued: true,
            observedStopped: null,
            refusal: 'supervisor-retirement-unverified',
          })),
        }
      : undefined;
  const target = input.context.project.processSupervisor.id;
  let predecessor: PredecessorPm2Handoff | null = null;
  let wire: PredecessorWireBindings | null = null;
  let undoTargetActivation: (() => Promise<void>) | null = null;
  try {
    predecessor = await measureStageOperation('predecessor-retirement', () =>
      stopPredecessorPm2Processes({
        supervisorId: target,
        activeLayout: input.activeLayout,
        targetBindingStrategy: input.activation.targetBindingStrategy,
        cwd: input.context.stateRoot,
        onStopIssued(names) {
          issuedAt = Date.now();
          issuedNames = names;
        },
      }),
    );
    if (predecessor) {
      recordEngineEvidence(
        `⚠ supervisor handoff: stopped ${predecessor.names.join(', ')} in PM2 before ${target} starts this release`,
      );
      wire = await withdrawPredecessorWireBindings({
        stateRoot: input.context.stateRoot,
      });
      if (wire.services.length)
        recordEngineEvidence(
          `⚠ supervisor handoff: took back ${wire.services.join(', ')} from the PM2 release socket for ${target} to publish`,
        );
    }
    targetCalled = true;
    const activationInput: ReleaseProcessActivationInput =
      predecessor && input.onPendingHandoff
        ? {
            ...input.activation,
            onRollbackActivation(undo) {
              undoTargetActivation = undo;
              input.activation.onRollbackActivation?.(undo);
            },
          }
        : input.activation;
    const result = await measureStageOperation('supervisor-activation', () =>
      input.context.project.processSupervisor.activate(input.context, activationInput),
    );
    if (predecessor) {
      if (input.onPendingHandoff) {
        const stopped = predecessor;
        const withdrawnWire = wire;
        input.onPendingHandoff(
          createPendingPredecessorHandoff({
            names: stopped.names,
            target,
            undoTargetActivation,
            forget: () => forgetPredecessor(stopped, target),
            restorePredecessor: () => restorePredecessor(stopped, withdrawnWire, true),
          }),
        );
      } else {
        await forgetPredecessor(predecessor, target);
      }
    }
    return {
      ...result,
      predecessorRetirement: retirement(true),
      ...(result.progress && issuedAt !== undefined
        ? { progress: { ...result.progress, predecessorStop: 'attempted' } }
        : {}),
    };
  } catch (cause) {
    if (predecessor) await restorePredecessor(predecessor, wire);
    if (cause instanceof ProcessActivationFailure) {
      cause.result.predecessorRetirement = retirement(targetCalled);
      if (issuedAt !== undefined && cause.result.progress)
        cause.result.progress.predecessorStop = 'attempted';
      throw cause;
    }
    const completedAt = new Date().toISOString();
    const stops: ProcessStopEvidence[] = issuedNames.map((name) => ({
      name,
      wave: 0,
      pid: null,
      startedAt: new Date(issuedAt ?? started).toISOString(),
      completedAt,
      exitCode: null,
      signal: null,
      status: 'unverified',
      commandIssued: true,
      observedStopped: null,
      refusal: 'supervisor-retirement-unverified',
    }));
    throw new ProcessActivationFailure(
      'Supervisor activation did not complete',
      {
        predecessorRetirement: retirement(targetCalled),
        actions: input.activation.actions,
        after: {},
        observation: 'unknown',
        observationFailure:
          'The target supervisor or predecessor retirement did not provide a complete readback.',
        progress: {
          predecessorStop: issuedAt === undefined ? 'not-attempted' : 'attempted',
          candidateStart: targetCalled ? 'unknown' : 'not-attempted',
          currentSwitch: targetCalled ? 'unknown' : 'not-attempted',
          activationCompleted: false,
        },
        operations:
          issuedAt === undefined
            ? []
            : [
                { id: 'inspect', durationMs: issuedAt - started },
                { id: 'delete', durationMs: Date.now() - issuedAt, stops },
              ],
      },
      { cause },
    );
  }
}

/**
 * The target started this release, so the predecessor leaves PM2. A refusal here does not undo a
 * started release: it is said, with the command that finishes the handoff, because a stopped process
 * left in the dump would be started again by `pm2 resurrect` beside the unit.
 */
async function forgetPredecessor(
  predecessor: PredecessorPm2Handoff,
  target: string,
): Promise<void> {
  try {
    await predecessor.forget();
    recordEngineEvidence(
      `⚠ supervisor handoff: removed ${predecessor.names.join(', ')} from PM2 after ${target} started this release`,
    );
  } catch (cause) {
    recordEngineEvidence(
      `⚠ supervisor handoff: ${target} serves this release, but PM2 still lists ${predecessor.names.join(', ')} (${describeFailure(cause)}); finish with: pm2 delete ${predecessor.names.join(' ')} && pm2 save --force`,
    );
  }
}

function createPendingPredecessorHandoff(input: {
  names: readonly string[];
  target: string;
  undoTargetActivation: (() => Promise<void>) | null;
  forget: () => Promise<void>;
  restorePredecessor: () => Promise<void>;
}): PendingPredecessorHandoff {
  let settled = false;
  return {
    names: input.names,
    canUndoTargetActivation: input.undoTargetActivation !== null,
    async forget() {
      if (settled) return;
      settled = true;
      await input.forget();
    },
    async restore() {
      if (settled) return;
      if (!input.undoTargetActivation) {
        throw new Error(
          `supervisor-handoff-rollback-unsupported: ${input.target} did not register an activation rollback handler, so the stopped predecessor (${input.names.join(', ')}) cannot be restored automatically`,
        );
      }
      settled = true;
      await input.undoTargetActivation();
      await input.restorePredecessor();
    },
  };
}

/** The target did not start (or failed verification): the predecessor serves again, and the release says whether it does. */
async function restorePredecessor(
  predecessor: PredecessorPm2Handoff,
  wire: PredecessorWireBindings | null,
  rethrow = false,
): Promise<void> {
  try {
    await predecessor.restore();
    recordEngineEvidence(
      `↺ supervisor handoff: started ${predecessor.names.join(', ')} again in PM2`,
    );
  } catch (cause) {
    recordEngineEvidence(
      `✗ supervisor handoff: ${predecessor.names.join(', ')} did not start again in PM2 (${describeFailure(cause)}); start them with: pm2 start ${predecessor.names.join(' ')}`,
    );
    if (rethrow) throw cause;
  }
  if (!wire?.services.length) return;
  const refused = await wire.restore();
  if (refused.length === 0)
    recordEngineEvidence(
      `↺ supervisor handoff: published ${wire.services.join(', ')} again for the PM2 release`,
    );
  else {
    for (const line of refused)
      recordEngineEvidence(`✗ supervisor handoff: not published again: ${line}`);
    if (rethrow)
      throw new Error(`supervisor-handoff-wire-restore-refused: ${refused.join('; ')}`);
  }
}
