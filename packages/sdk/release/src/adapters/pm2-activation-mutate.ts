import { getReleaseProcesses } from '../contract/project.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import type { ProcessStopEvidence } from '../process/process-activation-stop.ts';
import { sameInstance } from '../process/process-binding.ts';
import { savePm2Dump } from '../supervisor/pm2-save.ts';
import { preparePm2ApplicationActivation } from './pm2-activation-context.ts';
import type { Pm2ActivationRun, Pm2PriorState } from './pm2-activation-run.ts';
import { captureInitialPm2 } from './pm2-initial-adoption.ts';
import { assertCanonicalRuntimeBinding, readApps, snapshots } from './pm2-inspection.ts';
import {
  mutateProcesses,
  planPm2Mutation,
  requiresPm2StopBarrier,
} from './pm2-mutation.ts';
import { resolvePm2PredecessorReplacements } from './pm2-predecessor-replacement.ts';
import { verifyPm2PredecessorStopTimeouts } from './pm2-predecessor-stop-timeout.ts';
import { parsePm2StopRow, safeParsePm2StopRow } from './pm2-stop-instance.ts';
import { resolvePm2StopPolicies } from './pm2-stop-policy.ts';

/** What the activation has decided to change, before it changes anything. */
export interface Pm2MutationPlan {
  readonly registeredNames: Set<string>;
  readonly stopProcesses: NonNullable<Parameters<typeof planPm2Mutation>[2]>;
  readonly mutation: ReturnType<typeof planPm2Mutation>;
  readonly stopEvidence: ProcessStopEvidence[];
  readonly stopTimeoutInstances: Awaited<
    ReturnType<typeof verifyPm2PredecessorStopTimeouts>
  >;
  readonly activationEnvironment: Awaited<
    ReturnType<typeof preparePm2ApplicationActivation>
  >;
}

function interruptionMsOf(run: Pm2ActivationRun): number | null {
  return run.interruptionStartedAt === null
    ? null
    : Date.now() - run.interruptionStartedAt;
}

/** The processes as the stop barrier sees them: what they declare and what they ran with. */
function stopProcessesOf(run: Pm2ActivationRun, prior: Pm2PriorState) {
  const { currentSnapshots } = prior;
  return getReleaseProcesses(run.context.project).map((process) => ({
    name: process.name,
    stopExitPolicy: process.stopExitPolicy,
    wireServices:
      currentSnapshots[process.name]?.runtimeGeneration?.process.wireServices ??
      process.wireServices,
    dependsOn: [
      ...new Set([
        ...(process.dependsOn ?? []),
        ...(currentSnapshots[process.name]?.runtimeGeneration?.process.dependsOn ?? []),
      ]),
    ],
  }));
}

/** Plan the mutation, prove the predecessors' stop timeouts and prepare the application's environment. */
export async function planActivation(
  run: Pm2ActivationRun,
  prior: Pm2PriorState,
): Promise<Pm2MutationPlan> {
  const { context, input, config, operations, progress } = run;
  const quiescence = input.maintenanceQuiescence;
  const registeredNames = new Set(prior.apps.map((app) => app.name));
  const stopProcesses = stopProcessesOf(run, prior);
  const mutation = planPm2Mutation(input.actions, registeredNames, stopProcesses);
  const stopTimeoutInstances = await verifyPm2PredecessorStopTimeouts({
    context,
    activation: input,
    names: [...mutation.stale, ...mutation.reload],
    apps: prior.apps,
    snapshots: prior.currentSnapshots,
    evidence: run.predecessorStopTimeouts,
  });
  if (run.predecessorStopTimeouts.length)
    await input.checkpoint?.({
      actions: input.actions,
      after: prior.currentSnapshots,
      observation: 'complete',
      operations,
      progress,
    });
  await captureInitialPm2(context, input, prior.apps, config.initialAdoption);
  const activationEnvironment =
    quiescence && config.applicationLifecycle
      ? {
          [APPLICATION_ACTIVATION_CONTEXT_ENV]:
            quiescence.applicationActivationContext ??
            (() => {
              throw new Error('pm2-maintenance-application-context-missing');
            })(),
        }
      : await preparePm2ApplicationActivation(
          context,
          input,
          config.applicationLifecycle,
        );
  return {
    registeredNames,
    stopProcesses,
    mutation,
    stopEvidence: [],
    stopTimeoutInstances,
    activationEnvironment,
  };
}

/** The rows a stop has to match: a replacement, a timeout or a barrier makes the row mandatory. */
function expectedStopInstances(
  run: Pm2ActivationRun,
  prior: Pm2PriorState,
  plan: Pm2MutationPlan,
) {
  const { input } = run;
  return Object.fromEntries(
    prior.apps
      .filter((app) => plan.mutation.stale.includes(app.name))
      .flatMap((app) => {
        if (
          input.predecessorReplacements?.length ||
          plan.stopTimeoutInstances[app.name] ||
          requiresPm2StopBarrier(plan.stopProcesses, undefined)
        )
          return [[app.name, parsePm2StopRow(app)]];
        const parsed = safeParsePm2StopRow(app);
        return parsed.success ? [[app.name, parsed.data]] : [];
      }),
  );
}

/** A replacement or a quiesced node checkpoints through the caller before the first stop. */
function replacementCheckpoint(run: Pm2ActivationRun, plan: Pm2MutationPlan) {
  const { input, operations, progress } = run;
  if (!(input.predecessorReplacements?.length || input.maintenanceQuiescence))
    return undefined;
  return async () => {
    if (!input.checkpoint) throw new Error('Replacement checkpoint unavailable');
    await input.checkpoint({
      actions: input.actions,
      after: {},
      observation: 'unknown',
      progress,
      operations: operations.some((operation) => operation.id === 'delete')
        ? operations
        : [...operations, { id: 'delete', durationMs: 0, stops: plan.stopEvidence }],
    });
  };
}

/** Stop the stale processes, reload and start the rest. */
export async function mutateRegistry(
  run: Pm2ActivationRun,
  prior: Pm2PriorState,
  plan: Pm2MutationPlan,
): Promise<void> {
  const { context, input, config, progress, operations } = run;
  const quiescence = input.maintenanceQuiescence;
  const expectedInstances = expectedStopInstances(run, prior, plan);
  const predecessorReplacements = await resolvePm2PredecessorReplacements({
    context,
    activation: input,
    snapshots: prior.currentSnapshots,
    rows: expectedInstances,
    probe: config.predecessorReplacementProbe,
  });
  const stopPolicies = await resolvePm2StopPolicies({
    context,
    names: plan.mutation.stale,
    snapshots: prior.currentSnapshots,
  });
  if (
    (requiresPm2StopBarrier(plan.stopProcesses, stopPolicies) ||
      plan.mutation.stale.some(
        (name) => plan.stopTimeoutInstances[name] !== undefined,
      )) &&
    plan.mutation.stale.some((name) => !expectedInstances[name])
  )
    throw new Error('PM2 stop instance unavailable');
  await mutateProcesses({
    context,
    bindings: input.bindings,
    actions: input.actions,
    registeredNames: plan.registeredNames,
    privateEnvironment: input.privateEnvironment,
    activationEnvironment: plan.activationEnvironment,
    stopProcesses: plan.stopProcesses,
    stopEvidence: plan.stopEvidence,
    expectedInstances,
    stopPolicies,
    maintenanceQuiescence: quiescence,
    stopTimeoutInstances: plan.stopTimeoutInstances,
    stopTimeoutEvidence: run.predecessorStopTimeouts,
    predecessorReplacements,
    replacementProbe: config.predecessorReplacementProbe,
    beforeCandidateStart: input.beforeCandidateStart,
    beforeStop: run.wire?.beforeStop,
    checkpoint: replacementCheckpoint(run, plan),
    progress,
    onPredecessorStop: () => {
      if (prior.targetBindingChange && run.interruptionStartedAt === null)
        run.interruptionStartedAt = Date.now();
    },
    onOperation: (id, durationMs) =>
      operations.push({
        id,
        durationMs,
        ...(id === 'delete' ? { stops: plan.stopEvidence } : {}),
      }),
  });
}

/** Read the registry again and prove every bound process is the one that was asked for. */
async function readBack(run: Pm2ActivationRun) {
  const { context, input } = run;
  const startedAt = Date.now();
  const afterApps = await readApps(context.project);
  const afterAppByName = new Map(afterApps.map((app) => [app.name, app]));
  const after = await snapshots(context, afterApps, input.bindings);
  for (const process of getReleaseProcesses(context.project).filter(
    (one) => input.bindings[one.name] !== undefined,
  )) {
    const name = process.name;
    const binding = input.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);
    after[name] = await assertCanonicalRuntimeBinding(
      context,
      afterAppByName.get(name),
      after[name],
      binding,
    );
    if (input.actions[name] === 'skip') {
      const before = input.before[name];
      const current = after[name];
      if (!before || !current || !sameInstance(before, current)) {
        throw new Error(`Skipped process changed during activation: ${name}`);
      }
    }
  }
  run.operations.push({ id: 'readback', durationMs: Date.now() - startedAt });
  return after;
}

/** Read back, publish Wire, switch `current` and save the PM2 state. */
export async function completeActivation(
  run: Pm2ActivationRun,
  plan: Pm2MutationPlan,
): Promise<ProcessActivationResult> {
  const { context, input, operations, progress } = run;
  const after = await readBack(run);
  if (progress.candidateStart === 'attempted') progress.candidateStart = 'observed';
  await run.wire?.publish();
  const interruptionMs = interruptionMsOf(run);
  if (!input.sameRelease) {
    progress.currentSwitch = 'attempted';
    await input.switchCurrent();
    progress.currentSwitch = 'completed';
  }
  const saveStartedAt = Date.now();
  if (plan.mutation.save) await savePm2Dump(context.stateRoot);
  operations.push({ id: 'save', durationMs: Date.now() - saveStartedAt });
  return {
    actions: input.actions,
    after,
    observation: 'complete',
    operations,
    progress,
    interruptionMs,
  };
}

/** What was observed after the mutation failed, or that it could not be. */
export async function failedMutation(
  run: Pm2ActivationRun,
  error: unknown,
): Promise<ProcessActivationFailure> {
  const { context, input, operations, progress } = run;
  let result: ProcessActivationResult;
  try {
    result = {
      actions: input.actions,
      after: await snapshots(context, await readApps(context.project), input.bindings),
      observation: 'complete',
      operations,
      progress,
      interruptionMs: interruptionMsOf(run),
    };
  } catch (observationError) {
    result = {
      actions: input.actions,
      after: {},
      observation: 'unknown',
      observationFailure: String(observationError).slice(0, 512),
      operations,
      progress,
      interruptionMs: interruptionMsOf(run),
    };
  }
  return new ProcessActivationFailure('PM2 activation failed', result, { cause: error });
}
