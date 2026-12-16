import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import {
  assertExactKeys,
  type ProcessActivationEvidenceSchema,
  ProcessActivationIntentSchema,
} from '../../process/process-activation.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { type ActivationInternal, admitActivation } from './activation-admission.ts';
import { commitProcessActivation } from './activation-commit.ts';
import { activationCurrent } from './activation-current.ts';
import {
  assertTargetBindingPolicy,
  planActivationActions,
  recordPreviousBindings,
} from './activation-decisions.ts';
import { activateFilesystemRelease } from './activation-filesystem.ts';
import { bindActivationProcesses } from './activation-process-bindings.ts';
import { inspectActivationProcesses } from './activation-process-state.ts';
import { resolveActivationRouteComposition } from './activation-route-composition.ts';
import { captureLogOffsets, reportStageFailureLogs } from './logs.ts';

/**
 * Activates a sealed release: admits it, looks at the processes, binds each to the tree it is to
 * serve, asks the supervisor for its plan, records the intent, then commits the switch. Each phase
 * is a module of its own; this is the order they run in. `privateEnvironment` is the snapshot of
 * the operation that activates; the supervisor delivers it to the processes it starts, under each
 * generation's own bindings.
 */
export async function activateRelease(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  internal: ActivationInternal = {},
): Promise<ReturnType<typeof ProcessActivationEvidenceSchema.parse>> {
  const admission = await measureStageOperation('activation-admission', () =>
    admitActivation(options, internal),
  );
  const {
    layout,
    metadata,
    activeSha,
    sameRelease,
    targetBindingStrategy,
    allNames,
    selectedProcesses,
    processOutputs,
    planDigest,
    previouslyVerified,
  } = admission;
  if (options.processMode === 'filesystem') {
    const evidence = await measureStageOperation('filesystem-activation', () =>
      activateFilesystemRelease({
        options,
        layout,
        metadata,
        activeSha,
        planDigest,
        onEvidence: internal.onEvidence,
      }),
    );
    internal.onEvidence?.(evidence);
    return evidence;
  }

  if (options.project.processSupervisor.preflightAccess) {
    await measureStageOperation('deployment-access-tools', async () => {
      await options.project.processSupervisor.preflightAccess?.();
    });
  }

  const state = await measureStageOperation('process-inspection', () =>
    inspectActivationProcesses(options, internal, admission),
  );
  const bindings = await measureStageOperation('process-bindings', () =>
    bindActivationProcesses(options, internal, admission, state),
  );
  assertExactKeys('Process binding', allNames, bindings);

  const routeComposition = internal.automaticRecovery
    ? null
    : await measureStageOperation('route-composition', () =>
        resolveActivationRouteComposition({
          options,
          layout,
          bindings,
          selectedProcesses,
        }),
      );

  const { decisions, actions, targetBindingChange } = await measureStageOperation(
    'action-plan',
    () => planActivationActions(options, admission, state, bindings),
  );
  const previousBindings = await measureStageOperation('previous-bindings', () =>
    recordPreviousBindings(options, admission, state),
  );
  assertTargetBindingPolicy(options, admission, targetBindingChange);

  const { processContext, before, maintenanceQuiescence } = state;
  /*
   * Asked of every strategy: a disruptive release restarts its processes before it puts its routes
   * behind the node's switch, so a switch that cannot take them is refused here, not after.
   */
  if (Object.values(actions).some((action) => action !== 'skip'))
    await options.project.processSupervisor.preflightTargetBindingHandoff?.(
      processContext,
      { actions, targetBindingStrategy },
    );
  const logOffsets = await measureStageOperation('log-offsets', () =>
    captureLogOffsets(options.project, layout.stateRoot, processContext),
  );
  const initialLogOffsets = { ...logOffsets };

  const intent = ProcessActivationIntentSchema.parse({
    schemaVersion: 1,
    planDigest,
    targetBindingStrategy,
    selectedProcesses,
    actions,
    decisions,
    intendedBindings: bindings,
    previousBindings,
    before,
    createdAt: new Date().toISOString(),
  });
  await measureStageOperation('activation-intent', () =>
    writeReleaseMetadata(layout, {
      ...metadata,
      logOffsets,
      processActivationIntent: intent,
    }),
  );

  const { switchCurrent, restoreCurrent, isCurrentSwitched } = activationCurrent(
    layout,
    options.sha,
    activeSha,
  );

  const mutatedRoles = Object.entries(actions)
    .filter(([, action]) => action !== 'skip')
    .map(([name]) => name);
  try {
    return await commitProcessActivation({
      options,
      layout,
      intent,
      logOffsets,
      processOutputs,
      sameRelease,
      previouslyVerified,
      activate: (checkpoint) =>
        measureStageOperation('supervisor-activation', () =>
          processContext.project.processSupervisor.activate(processContext, {
            maintenanceQuiescence,
            privateEnvironment,
            sameRelease,
            previouslyVerified,
            targetBindingStrategy,
            selectedProcesses,
            bindings,
            before,
            actions,
            checkpoint,
            beforeCandidateStart: async (names) => {
              const successorOffsets = await captureLogOffsets(
                options.project,
                layout.stateRoot,
                processContext,
              );
              for (const name of names) {
                const offset = successorOffsets[name];
                if (!offset) throw new Error(`Candidate log cursor missing: ${name}`);
                logOffsets[name] = offset;
              }
              await writeReleaseMetadata(layout, {
                ...(await readReleaseMetadata(layout)),
                logOffsets,
                predecessorLogOffsets: initialLogOffsets,
              });
            },
            switchCurrent,
            restoreCurrent,
          }),
        ),
      isCurrentSwitched,
      automaticRecovery: internal.automaticRecovery,
      candidateRouteCheckpoints: state.candidateRouteCheckpoints,
      routeComposition,
      routeUpstreams: async () =>
        (await options.project.processSupervisor.routeUpstreams?.(processContext)) ??
        null,
      onEvidence: internal.onEvidence,
    });
  } catch (error) {
    return await reportStageFailureLogs(
      error,
      options,
      layout,
      logOffsets,
      privateEnvironment,
      mutatedRoles,
    );
  }
}
