import type { ReleaseProject } from '../contract/project.ts';
import {
  type ReleaseProcessBinding,
  ReleaseProcessBindingSchema,
} from '../process/process-binding.ts';
import type { ReleaseMetadata } from './evidence-schema.ts';

export function releaseObservationBindingIdentity(
  project: ReleaseProject,
  metadata: ReleaseMetadata,
  processName: string,
): ReleaseProcessBinding['observationIdentity'] {
  const managed = project.managedApplicationRuntime;
  if (!metadata.observationArtifactIdentity) return undefined;
  const role = managed?.roles?.find((candidate) => candidate.processName === processName);
  const unit = project.processSupervisor.runtimeBindings;
  const processTargets =
    project.runtimeManifest?.targets.filter(
      (target) => target.kind === 'pm2' && target.processName === processName,
    ) ?? [];
  const targets =
    processTargets.length > 0
      ? processTargets
      : (project.runtimeManifest?.targets.filter(
          (target) =>
            target.kind === 'systemd' &&
            unit?.kind === 'systemd' &&
            unit.processes[processName]?.unit === target.unit,
        ) ?? []);
  if (!managed && targets.length === 0) return undefined;
  if (!managed && targets.length !== 1)
    throw new Error('release-component-target-ambiguous');
  if (managed && managed.processName !== processName && !role) return undefined;
  const targetId = managed ? (role?.id ?? managed.runtime.targetId) : targets[0]?.id;
  if (!targetId) throw new Error('release-component-target-unavailable');
  return ReleaseProcessBindingSchema.shape.observationIdentity.unwrap().parse({
    componentId: managed?.componentId ?? project.productRelease?.unit.id ?? project.id,
    targetId,
    artifact: metadata.observationArtifactIdentity,
  });
}
