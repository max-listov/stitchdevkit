import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { measureStageOperation } from '../engine/stage-operations.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import type { Pm2SupervisorConfig } from './pm2.ts';
import {
  completeActivation,
  failedMutation,
  mutateRegistry,
  planActivation,
} from './pm2-activation-mutate.ts';
import {
  assertSkippedProcessesUnchanged,
  handOffTargetBinding,
  readPriorState,
} from './pm2-activation-prior.ts';
import { openPm2ActivationRun, type Pm2ActivationRun } from './pm2-activation-run.ts';
import { readApps, snapshots } from './pm2-inspection.ts';

/** Undo the Wire preparation, and say which of the two failures it was when both happen. */
async function cleanUpWire(run: Pm2ActivationRun, cause: unknown): Promise<unknown> {
  const { context, wire } = run;
  try {
    await wire?.cleanup();
    if (wire)
      await wire.restoreUnstopped(
        await snapshots(context, await readApps(context.project)),
      );
    return cause;
  } catch (cleanupFailure) {
    return new AggregateError(
      [cause, cleanupFailure],
      'PM2 activation and Wire cleanup failed',
    );
  }
}

/** A refusal before the mutation started: what the registry looks like now, if it can be read. */
async function refusedActivation(
  run: Pm2ActivationRun,
  cause: unknown,
): Promise<ProcessActivationFailure> {
  const { context, input, operations, progress } = run;
  let after = {};
  let observation: ProcessActivationResult['observation'] = 'unknown';
  let observationFailure: string | undefined;
  try {
    after = await snapshots(context, await readApps(context.project), input.bindings);
    observation = 'complete';
  } catch (observationError) {
    observationFailure = String(observationError).slice(0, 512);
  }
  return new ProcessActivationFailure(
    'PM2 activation refused',
    {
      actions: input.actions,
      after,
      observation,
      observationFailure,
      operations,
      progress,
    },
    { cause },
  );
}

export async function activatePm2(
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  config: Pm2SupervisorConfig,
): Promise<ProcessActivationResult> {
  const run = openPm2ActivationRun(context, input, config);
  try {
    const prior = await measureStageOperation('prior-state', () => readPriorState(run));
    if (prior.targetBindingChange && input.targetBindingStrategy === 'zero-downtime')
      return await handOffTargetBinding(run);
    await measureStageOperation('skipped-unchanged', () =>
      assertSkippedProcessesUnchanged(run, prior),
    );
    const plan = await measureStageOperation('plan', () => planActivation(run, prior));
    try {
      await measureStageOperation('registry-mutation', () =>
        mutateRegistry(run, prior, plan),
      );
      return await measureStageOperation('completion', () =>
        completeActivation(run, plan),
      );
    } catch (error) {
      throw await failedMutation(run, error);
    }
  } catch (originalCause) {
    const cause = await cleanUpWire(run, originalCause);
    if (cause instanceof ProcessActivationFailure) throw cause;
    throw await refusedActivation(run, cause);
  }
}
