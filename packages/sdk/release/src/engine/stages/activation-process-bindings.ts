import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { getReleaseProcessBindingEnvironment } from '../../contract/environment.ts';
import type { ReleaseProcessBinding } from '../../process/process-binding.ts';
import { assertBindingRoot } from '../../process/process-binding-runtime.ts';
import { readRecordedReleaseUnits } from '../../runtime/release-units.ts';
import { createRevisionBoundSystemdUnit } from '../../supervisor/systemd-boot-binding.ts';
import { hashOutputTrees } from '../candidate.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { releaseBindingFor } from '../release-binding.ts';
import { releaseObservationBindingIdentity } from '../release-observation-binding.ts';
import { reusedOutputForProcess } from '../reused-output.ts';
import type { ActivationAdmission, ActivationInternal } from './activation-admission.ts';
import {
  assertSnapshotMatchesBinding,
  outputsForProcess,
  reconcileRecordedOutputs,
} from './activation-bindings.ts';
import type { ActivationProcessState } from './activation-process-state.ts';

interface BindingInputs {
  options: ReleaseOptions;
  internal: ActivationInternal;
  admission: ActivationAdmission;
  state: ActivationProcessState;
  targetOutputTrees: Record<string, string>;
  /** The digest of each unit file the release carries, as it recorded them when it was prepared. */
  recordedUnits: ReadonlyMap<string, string>;
}

/** The output trees of the release being activated, held to the ones the sealed candidate recorded. */
async function targetOutputTreesOf(
  options: ReleaseOptions,
  internal: ActivationInternal,
  admission: ActivationAdmission,
): Promise<Record<string, string>> {
  const { metadata, layout, selectedProcesses, processOutputs } = admission;
  const outputPaths = [
    ...new Set(
      selectedProcesses
        .filter(
          (name) =>
            options.command !== 'rollback' ||
            metadata.processActivation?.bindings[name] === undefined,
        )
        .flatMap((name) => processOutputs[name] ?? []),
    ),
  ].sort();
  const targetOutputTrees = await hashOutputTrees(layout.releaseRoot, outputPaths, {
    project: options.project,
  });
  if (internal.verifiedCandidateOutputTrees) {
    const expectedTargetOutputTrees: Record<string, string> = {};
    for (const output of outputPaths) {
      const expected = internal.verifiedCandidateOutputTrees[output];
      if (!expected) {
        throw new Error(`Sealed candidate output evidence is missing: ${output}`);
      }
      expectedTargetOutputTrees[output] = expected;
    }
    if (canonicalJson(targetOutputTrees) !== canonicalJson(expectedTargetOutputTrees)) {
      throw new Error('Candidate component outputs changed after seal');
    }
  }
  return targetOutputTrees;
}

/** A selected process comes back to the composition a prior selective release recorded for it. */
async function recordedRollbackBinding(
  inputs: BindingInputs,
  name: string,
  recorded: ReleaseProcessBinding,
): Promise<ReleaseProcessBinding> {
  const { options, admission } = inputs;
  assertBindingRoot(admission.layout.releasesRoot, { kind: 'Process', name }, recorded);
  // A prior selective release restores its recorded composition, whose
  // processes may still be serving from several immutable source roots.
  const observed = await hashOutputTrees(
    recorded.releaseRoot,
    admission.processOutputs[name] ?? [],
    { project: options.project },
  );
  if (canonicalJson(observed) !== canonicalJson(recorded.outputs)) {
    throw new Error(`Selected rollback process output changed: ${name}`);
  }
  return recorded;
}

/** A selected process is bound to the release being activated. */
function newReleaseBinding(inputs: BindingInputs, name: string): ReleaseProcessBinding {
  const { options, internal, admission, state, targetOutputTrees } = inputs;
  const { layout, metadata, processOutputs } = admission;
  const recoverySnapshot = state.recoverySnapshots[name];
  const releaseEnvironment = getReleaseProcessBindingEnvironment(
    options.project,
    name,
    releaseBindingFor(options),
  );
  const runtimeBindings = options.project.processSupervisor.runtimeBindings;
  const systemdBinding =
    runtimeBindings?.kind === 'systemd' ? runtimeBindings.processes[name] : undefined;
  const managedUnit = systemdBinding
    ? createRevisionBoundSystemdUnit({
        project: options.project,
        releaseSha: options.sha,
        processName: name,
        binding: systemdBinding,
        issuedPorts: options.nodeIssuedPorts,
      })
    : null;
  if (
    internal.automaticRecovery &&
    managedUnit &&
    (!recoverySnapshot ||
      recoverySnapshot.releaseSha !== options.sha ||
      !recoverySnapshot.releaseEnvironment ||
      !recoverySnapshot.supervisorDefinitionSha256)
  ) {
    throw new Error(
      `Automatic rollback lacks exact prior systemd binding evidence: ${name}`,
    );
  }
  const observationIdentity = releaseObservationBindingIdentity(
    options.project,
    metadata,
    name,
  );
  return {
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    outputs: outputsForProcess(name, processOutputs, targetOutputTrees),
    ...(observationIdentity ? { observationIdentity } : {}),
    runtimeGeneration:
      recoverySnapshot?.runtimeGeneration ?? metadata.runtimeGenerations?.[name],
    releaseEnvironment:
      recoverySnapshot?.releaseSha === options.sha && recoverySnapshot.releaseEnvironment
        ? recoverySnapshot.releaseEnvironment
        : releaseEnvironment,
    ...(recoverySnapshot?.releaseSha === options.sha &&
    recoverySnapshot.supervisorDefinitionSha256
      ? { supervisorDefinitionSha256: recoverySnapshot.supervisorDefinitionSha256 }
      : managedUnit
        ? {
            supervisorDefinitionSha256:
              inputs.recordedUnits.get(managedUnit.unit) ?? managedUnit.sha256,
          }
        : {}),
  };
}

/** A process the activation leaves alone keeps the binding it has, once its outputs are proven unchanged. */
async function skippedProcessBinding(
  inputs: BindingInputs,
  name: string,
): Promise<ReleaseProcessBinding> {
  const { options, internal, admission, state } = inputs;
  const { metadata, processOutputs } = admission;
  const previous = state.previousBindings[name];
  if (!previous) throw new Error(`Skipped process has no previous binding: ${name}`);
  assertSnapshotMatchesBinding(name, state.before[name], previous);
  const verified = internal.verifiedReusedOutputBindings ?? {};
  const canReuseVerifiedIdentity = (processOutputs[name] ?? []).every((output) => {
    const evidence = reusedOutputForProcess(verified, output, name);
    return (
      evidence?.sha === previous.sha &&
      evidence.releaseRoot === previous.releaseRoot &&
      evidence.digest === previous.outputs[output]
    );
  });
  const observedOutputs = canReuseVerifiedIdentity
    ? Object.fromEntries(
        (processOutputs[name] ?? []).map((output) => {
          const evidence = reusedOutputForProcess(verified, output, name);
          if (!evidence) {
            throw new Error(
              `Verified reused-output evidence disappeared during activation: ${output}`,
            );
          }
          return [output, evidence.digest];
        }),
      )
    : await hashOutputTrees(previous.releaseRoot, processOutputs[name] ?? [], {
        project: options.project,
      });
  const recordedOutputs = await reconcileRecordedOutputs({
    outputs: processOutputs[name] ?? [],
    previous,
    observedOutputs,
  });
  if (canonicalJson(observedOutputs) !== canonicalJson(recordedOutputs)) {
    throw new Error(`Skipped process output changed in its runtime root: ${name}`);
  }
  if (options.command !== 'rollback') {
    for (const [output, digest] of Object.entries(recordedOutputs)) {
      const reused = reusedOutputForProcess(metadata.reusedOutputBindings, output, name);
      if (
        !reused ||
        reused.sha !== previous.sha ||
        reused.releaseRoot !== previous.releaseRoot ||
        reused.digest !== digest
      ) {
        throw new Error(
          `Skipped process binding differs from candidate evidence: ${name}`,
        );
      }
    }
  }
  return { ...previous, outputs: recordedOutputs };
}

/** The binding every process of the release is to have once the activation is done. */
export async function bindActivationProcesses(
  options: ReleaseOptions,
  internal: ActivationInternal,
  admission: ActivationAdmission,
  state: ActivationProcessState,
): Promise<Record<string, ReleaseProcessBinding>> {
  const inputs: BindingInputs = {
    options,
    internal,
    admission,
    state,
    targetOutputTrees: await targetOutputTreesOf(options, internal, admission),
    /* Only systemd bindings carry unit digests; a release under another supervisor reads none. */
    recordedUnits: new Map(
      options.project.processSupervisor.runtimeBindings?.kind === 'systemd'
        ? ((await readRecordedReleaseUnits(admission.layout.releaseRoot)) ?? []).map(
            (unit) => [unit.unit, unit.sha256],
          )
        : [],
    ),
  };
  const bindings: Record<string, ReleaseProcessBinding> = {};
  for (const name of admission.allNames) {
    if (admission.selected.has(name)) {
      const recorded =
        options.command === 'rollback'
          ? admission.metadata.processActivation?.bindings[name]
          : undefined;
      bindings[name] = recorded
        ? await recordedRollbackBinding(inputs, name, recorded)
        : newReleaseBinding(inputs, name);
    } else {
      bindings[name] = await skippedProcessBinding(inputs, name);
    }
    assertBindingRoot(
      admission.layout.releasesRoot,
      { kind: 'Process', name },
      bindings[name],
    );
  }
  return bindings;
}
