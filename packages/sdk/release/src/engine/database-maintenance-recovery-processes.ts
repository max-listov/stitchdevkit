import {
  observeProcessInstance,
  type ProcessInstance,
  probeProcessOwner,
} from 'stitchkit/process';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { assertExactKeys } from '../process/process-activation.ts';
import { sameProcessStartTime } from '../process/process-binding.ts';
import type { ReleaseMetadata } from './evidence-schema.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { assertSnapshotMatchesBinding } from './stages/activation-bindings.ts';

/** Capture actual operator-restored processes without claiming a new activation. */
export async function captureRecoveryServingProcesses(
  options: ReleaseOptions,
  metadata: ReleaseMetadata,
) {
  const evidence = metadata.processActivation;
  if (!evidence)
    throw new Error('Database recovery predecessor has no activated bindings');
  const layout = createReleaseLayout(options);
  const context = {
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    currentLink: layout.currentLink,
    stateRoot: layout.stateRoot,
    nodeProfileFile: options.nodeProfileFile,
  };
  const snapshots = await options.project.processSupervisor.inspect(context);
  const names = Object.keys(evidence.bindings).sort();
  assertExactKeys('Database recovery serving process inventory', names, snapshots);
  const instances: Record<string, ProcessInstance> = {};
  for (const name of names) {
    const snapshot = snapshots[name];
    const binding = evidence.bindings[name];
    if (
      !snapshot ||
      !binding ||
      snapshot.pid <= 0 ||
      snapshot.startTime?.status !== 'known'
    )
      throw new Error(`Database recovery serving instance is unavailable: ${name}`);
    assertSnapshotMatchesBinding(name, snapshot, binding);
    if (
      binding.runtimeGeneration &&
      canonicalJson(binding.runtimeGeneration) !==
        canonicalJson(snapshot.runtimeGeneration ?? null)
    )
      throw new Error(`Database recovery serving runtime generation changed: ${name}`);
    if (
      binding.releaseEnvironment &&
      canonicalJson(binding.releaseEnvironment) !==
        canonicalJson(snapshot.releaseEnvironment ?? null)
    )
      throw new Error(`Database recovery serving environment changed: ${name}`);
    if (
      binding.supervisorDefinitionSha256 &&
      binding.supervisorDefinitionSha256 !== snapshot.supervisorDefinitionSha256
    )
      throw new Error(`Database recovery serving definition changed: ${name}`);
    const observed = await observeProcessInstance(snapshot.pid);
    if (observed.state !== 'observed')
      throw new Error(`Database recovery native instance unavailable: ${name}`, {
        cause: observed.cause,
      });
    const owner = await probeProcessOwner(snapshot.pid, observed.instance);
    if (owner.identity !== 'matched' || owner.liveness !== 'alive')
      throw new Error(`Database recovery native instance not alive: ${name}`, {
        cause: owner.cause,
      });
    instances[name] = observed.instance;
  }
  return {
    snapshots,
    instances,
    async assertUnchanged() {
      const current = await options.project.processSupervisor.inspect(context);
      assertExactKeys('Database recovery serving process inventory', names, current);
      for (const name of names) {
        const before = snapshots[name];
        const after = current[name];
        const instance = instances[name];
        if (
          !before ||
          !after ||
          !instance ||
          canonicalJson(before) !== canonicalJson(after) ||
          !sameProcessStartTime(before, after)
        )
          throw new Error(`Database recovery serving instance changed: ${name}`);
        const owner = await probeProcessOwner(after.pid, instance);
        if (owner.identity !== 'matched' || owner.liveness !== 'alive')
          throw new Error(`Database recovery native instance changed: ${name}`, {
            cause: owner.cause,
          });
      }
    },
  };
}
