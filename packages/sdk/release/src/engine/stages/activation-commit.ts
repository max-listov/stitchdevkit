import type { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseRouteUpstreams } from '../../contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../../contract/observation.ts';
import type { DeploymentRouteCheckpoint } from '../../node/route/schema.ts';
import {
  assertExactKeys,
  type ProcessActivationEvidence,
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
  type ProcessActivationIntent,
  type ProcessActivationResult,
  validateSuccessfulProcessActivation,
} from '../../process/process-activation.ts';
import {
  createActivationSetIdentity,
  sameInstance,
} from '../../process/process-binding.ts';
import { operatorLine } from '../command-output.ts';
import type { ReleaseLogOffsetsSchema } from '../evidence-schema.ts';
import type { ReleaseLayout } from '../layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { measureStageOperation } from '../stage-operations.ts';
import {
  describeActivationRouteRefusal,
  installActivationRoutes,
  restoreActivationRoutes,
} from './activate-routes.ts';
import { deriveObservedBindings } from './activation-bindings.ts';
import { minimalFailedActivationCheckpoint } from './activation-failure-checkpoint.ts';
import type { resolveActivationRouteComposition } from './activation-route-composition.ts';

/** A checkpoint covers the supervisor and every subsequent validation/route/publication boundary. */
export async function commitProcessActivation(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  intent: ProcessActivationIntent;
  logOffsets: z.infer<typeof ReleaseLogOffsetsSchema>;
  processOutputs: Record<string, string[]>;
  sameRelease: boolean;
  previouslyVerified: boolean;
  activate: (
    checkpoint: (result: ProcessActivationResult) => Promise<void>,
  ) => Promise<ProcessActivationResult>;
  isCurrentSwitched: () => boolean;
  automaticRecovery?: boolean;
  candidateRouteCheckpoints: readonly DeploymentRouteCheckpoint[];
  routeComposition: Awaited<ReturnType<typeof resolveActivationRouteComposition>>;
  /** Where the supervisor sends the routes it moves itself, settled once its processes run. */
  routeUpstreams?: () => Promise<ReleaseRouteUpstreams | null>;
  onEvidence?: (evidence: ProcessActivationEvidence) => void;
}): Promise<ProcessActivationEvidence> {
  const { options, layout, intent, logOffsets } = input;
  const {
    planDigest,
    targetBindingStrategy,
    selectedProcesses,
    actions,
    decisions,
    before,
  } = intent;
  const bindings = intent.intendedBindings;
  const allNames = Object.keys(bindings).sort();
  const selected = new Set(selectedProcesses);
  let result: ProcessActivationResult | undefined;
  let checkpointWrites: Promise<void> = Promise.resolve();
  const checkpoint = async (complete: boolean): Promise<ProcessActivationEvidence> => {
    const observed = result;
    let observedBindings = {};
    let observationFailure = observed?.observationFailure;
    if (!complete && observed?.observation === 'complete') {
      // Failure collection itself must not discard stop facts if an output can no longer be read.
      try {
        observedBindings = await deriveObservedBindings({
          options,
          snapshots: observed.after,
          processOutputs: input.processOutputs,
        });
      } catch (error) {
        observedBindings = {};
        observationFailure = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, 512);
      }
    }
    return ProcessActivationEvidenceSchema.parse({
      schemaVersion: complete ? 2 : 1,
      planDigest,
      targetBindingStrategy,
      selectedProcesses,
      actions: observed?.actions ?? actions,
      decisions,
      bindings: complete ? bindings : observedBindings,
      ...(complete
        ? {
            activationSet: createActivationSetIdentity({
              logicalReleaseSha: options.sha,
              bindings,
            }),
          }
        : {}),
      before,
      predecessorBindings: intent.previousBindings,
      predecessorRetirement: observed?.predecessorRetirement,
      observation: observationFailure ? 'unknown' : (observed?.observation ?? 'unknown'),
      ...(observationFailure ? { observationFailure } : {}),
      ...(observed?.cleanupFailure ? { cleanupFailure: observed.cleanupFailure } : {}),
      after: observed?.after ?? {},
      supervisorStates: observed?.supervisorStates,
      operations: observed?.operations ?? [],
      handoff: observed?.handoff ?? null,
      timeline: observed?.timeline ?? null,
      servingGeneration: observed?.servingGeneration ?? null,
      interruptionMs: observed?.interruptionMs ?? null,
      progress: {
        predecessorStop:
          observed?.progress?.predecessorStop ??
          (observed?.predecessorRetirement ? 'attempted' : undefined),
        candidateStart:
          observed?.progress?.candidateStart ??
          (Object.entries(actions).every(
            ([name, action]) =>
              action === 'skip' ||
              (observed?.observation === 'complete' &&
                observed.after[name]?.status === 'online' &&
                observed.after[name]?.definitionCanonical &&
                observed.after[name]?.releaseSha === bindings[name]?.sha &&
                observed.after[name]?.releaseRoot === bindings[name]?.releaseRoot),
          )
            ? Object.values(actions).some((action) => action !== 'skip')
              ? 'observed'
              : 'not-attempted'
            : 'unknown'),
        currentSwitch: input.isCurrentSwitched()
          ? 'completed'
          : (observed?.progress?.currentSwitch ?? 'not-attempted'),
        activationCompleted: complete,
      },
      activatedAt: new Date().toISOString(),
    });
  };
  const persist = async (
    evidence: ProcessActivationEvidence,
    complete: boolean,
    routeCheckpoints?: DeploymentRouteCheckpoint[] | null,
  ) => {
    input.onEvidence?.(evidence);
    await writeReleaseMetadata(layout, {
      ...(await readReleaseMetadata(layout)),
      activatedAt: complete ? evidence.activatedAt : null,
      logOffsets,
      processActivation: evidence,
      activationPlan: options.plan ?? null,
      processActivationIntent: complete ? null : intent,
      ...(routeCheckpoints === undefined ? {} : { routeCheckpoints }),
    });
  };
  try {
    const activated = await input.activate((observed) => {
      const write = checkpointWrites.then(async () => {
        result = observed;
        await persist(await checkpoint(false), false);
      });
      checkpointWrites = write;
      return write;
    });
    /* A checkpoint still being written sets `result` to what it observed, so it settles first. */
    await measureStageOperation('activation-checkpoint', () => checkpointWrites);
    result = activated;
    await measureStageOperation('activation-checkpoint', async () =>
      persist(await checkpoint(false), false),
    );
    if (!input.sameRelease && !input.isCurrentSwitched())
      throw new Error(
        'Process supervisor completed activation without traffic/current switch',
      );
    assertExactKeys('Process action', allNames, result.actions);
    if (canonicalJson(result.actions) !== canonicalJson(actions))
      throw new Error('Process supervisor result differs from its validated plan');
    assertExactKeys('Process post-activation snapshot', allNames, result.after);
    for (const name of allNames) {
      const action = result.actions[name];
      if (!action) throw new Error(`Process action is missing: ${name}`);
      if (!selected.has(name) && action !== 'skip')
        throw new Error(`Unselected process was mutated: ${name}`);
      if (
        selected.has(name) &&
        action === 'skip' &&
        !(input.sameRelease && input.previouslyVerified)
      )
        throw new Error(`Selected process cannot skip a new activation: ${name}`);
      const after = result.after[name];
      const binding = bindings[name];
      if (!after || !binding) throw new Error(`Process evidence is missing: ${name}`);
      if (
        after.status !== 'online' ||
        !after.definitionCanonical ||
        after.releaseSha !== binding.sha ||
        after.releaseRoot !== binding.releaseRoot
      )
        throw new Error(`Process did not reach its expected binding: ${name}`);
      if (action === 'skip') {
        const previous = before[name];
        if (!previous || !sameInstance(previous, after))
          throw new Error(`Skipped process instance changed: ${name}`);
      }
    }
    // Routes follow process readback. A recovery restores the bytes captured by the failed candidate.
    let routeCheckpoints: DeploymentRouteCheckpoint[] | null = null;
    if (input.automaticRecovery) {
      await measureStageOperation('route-restore', () =>
        restoreActivationRoutes({
          checkpoints: input.candidateRouteCheckpoints,
          ...(options.nodeStateRoot ? { stateRoot: options.nodeStateRoot } : {}),
          ...(options.nodeProfileFile ? { profileFile: options.nodeProfileFile } : {}),
        }),
      );
    } else {
      const upstreams =
        input.routeComposition && input.routeUpstreams
          ? await measureStageOperation('route-upstreams', () =>
              (input.routeUpstreams ?? (async () => null))(),
            )
          : null;
      const routed = await measureStageOperation('route-install', () =>
        installActivationRoutes({
          identity: resolveReleaseObservationIdentity(options.project),
          manifest: input.routeComposition,
          issuedPorts: options.nodeIssuedPorts,
          ...(upstreams ? { upstreams } : {}),
          runtimeRoot: layout.runtimeRoot,
          beforeInstall: async (routeCheckpoint) => {
            routeCheckpoints ??= [];
            routeCheckpoints.push(routeCheckpoint);
            await writeReleaseMetadata(layout, {
              ...(await readReleaseMetadata(layout)),
              routeCheckpoints,
            });
          },
          ...(options.nodeStateRoot ? { stateRoot: options.nodeStateRoot } : {}),
          ...(options.nodeProfileFile ? { profileFile: options.nodeProfileFile } : {}),
        }),
      );
      const refused = routed.find((outcome) => outcome.status === 'refused');
      if (refused) throw new Error(describeActivationRouteRefusal(refused));
      routeCheckpoints = routed.flatMap((outcome) =>
        outcome.status === 'installed' ? [outcome.checkpoint] : [],
      );
    }
    const evidence = await measureStageOperation('activation-readback', () =>
      checkpoint(true),
    );
    validateSuccessfulProcessActivation({
      processOutputs: input.processOutputs,
      expectedSelectedProcesses: selectedProcesses,
      planDigest,
      evidence,
    });
    await measureStageOperation('activation-evidence', () =>
      persist(evidence, true, routeCheckpoints),
    );
    operatorLine(`✓ active release: ${options.sha}`);
    return evidence;
  } catch (error) {
    let cause = error;
    try {
      await checkpointWrites;
    } catch (checkpointError) {
      if (checkpointError !== error)
        cause = new AggregateError(
          [error, checkpointError],
          'Activation failed while its durable checkpoint was being written',
        );
    }
    if (error instanceof ProcessActivationFailure) result = error.result;
    let evidence: ProcessActivationEvidence;
    try {
      evidence = await checkpoint(false);
    } catch (checkpointError) {
      cause = new AggregateError(
        [error, checkpointError],
        'Activation failed and its adapter checkpoint was invalid',
      );
      evidence = minimalFailedActivationCheckpoint({
        intent,
        result,
        currentSwitched: input.isCurrentSwitched(),
        cause: checkpointError,
      });
    }
    try {
      await persist(evidence, false);
    } catch (checkpointError) {
      cause = new AggregateError(
        [cause, checkpointError],
        'Activation failed and its durable checkpoint could not be written',
      );
    }
    if (error instanceof ProcessActivationFailure && cause === error) throw error;
    throw new ProcessActivationFailure(
      'Process activation did not complete',
      {
        actions: evidence.actions,
        after: evidence.after,
        observation: evidence.observation ?? 'unknown',
        observationFailure: evidence.observationFailure,
        predecessorRetirement: evidence.predecessorRetirement,
        operations: evidence.operations,
        progress: evidence.progress,
        servingGeneration: result?.servingGeneration,
      },
      { cause },
    );
  }
}
