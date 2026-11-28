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
import type { ReleaseLayout } from '../layout.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { retirePredecessorPm2Processes } from './supervisor-handoff.ts';

/** Supervisor retirement is part of activation, so a failure before target start is also checkpointed. */
export async function activateSupervisorWithHandoff(input: {
  context: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  activeLayout: ReleaseLayout | null;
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
  try {
    const retired = await measureStageOperation('predecessor-retirement', () =>
      retirePredecessorPm2Processes({
        supervisorId: input.context.project.processSupervisor.id,
        activeLayout: input.activeLayout,
        targetBindingStrategy: input.activation.targetBindingStrategy,
        cwd: input.context.stateRoot,
        onStopIssued(names) {
          issuedAt = Date.now();
          issuedNames = names;
        },
      }),
    );
    if (retired.length)
      console.warn(
        `⚠ supervisor handoff: removed ${retired.join(', ')} from PM2 before ${input.context.project.processSupervisor.id} starts this release`,
      );
    targetCalled = true;
    const result = await measureStageOperation('supervisor-activation', () =>
      input.context.project.processSupervisor.activate(input.context, input.activation),
    );
    return {
      ...result,
      predecessorRetirement: retirement(true),
      ...(result.progress && issuedAt !== undefined
        ? { progress: { ...result.progress, predecessorStop: 'attempted' } }
        : {}),
    };
  } catch (cause) {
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
