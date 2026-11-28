import type { ReleaseProbe } from './adapters.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';

/** Probe ids, dependencies and phases hold together, and everything that names a probe names a real one. */
export function validateProbes(project: ReleaseProjectBase, ctx: ProjectIssueSink): void {
  const probeIds = new Set<string>();
  const probesById = new Map(project.probes.map((probe) => [probe.id, probe]));
  for (const probe of project.probes) {
    if (probeIds.has(probe.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['probes'],
        message: `release probe id must be unique: ${probe.id}`,
      });
    }
    probeIds.add(probe.id);
    for (const dependency of probe.dependsOn ?? []) {
      const dependencyProbe = probesById.get(dependency);
      if (!dependencyProbe) {
        ctx.addIssue({
          code: 'custom',
          path: ['probes'],
          message: `release probe dependency is unknown: ${probe.id} -> ${dependency}`,
        });
      } else if (
        dependencyProbe.phase !== probe.phase &&
        !(probe.phase === 'public' && dependencyProbe.phase === 'post-activation')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['probes'],
          message: `release probe dependency crosses phases: ${probe.id} -> ${dependency}`,
        });
      }
    }
    if (probe.process && probe.phase === 'pre-activation') {
      ctx.addIssue({
        code: 'custom',
        path: ['probes'],
        message: `process-bound probe must be post-activation or public: ${probe.id}`,
      });
    }
  }
  if (
    project.availabilityMeasurement &&
    !probeIds.has(project.availabilityMeasurement.probeId)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['availabilityMeasurement', 'probeId'],
      message: `availability measurement probe is unknown: ${project.availabilityMeasurement.probeId}`,
    });
  }
  for (const [targetIndex, target] of (
    project.runtimeManifest?.targets ?? []
  ).entries()) {
    for (const [probeIndex, probe] of target.probes.entries()) {
      if (!probeIds.has(probe)) {
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeManifest', 'targets', targetIndex, 'probes', probeIndex],
          message: `runtime target references unknown probe: ${probe}`,
        });
      }
    }
  }
  if (
    project.managedApplicationRuntime &&
    !probeIds.has(project.managedApplicationRuntime.readinessProbeId)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['managedApplicationRuntime', 'readinessProbeId'],
      message: `managed-application-runtime readiness probe is unknown: ${project.managedApplicationRuntime.readinessProbeId}`,
    });
  }
  const probePhases: ReleaseProbe['phase'][] = [
    'pre-activation',
    'post-activation',
    'public',
  ];
  for (const phase of probePhases) {
    const pending = new Set(
      project.probes.filter((probe) => probe.phase === phase).map((probe) => probe.id),
    );
    const completed = new Set(
      phase === 'public'
        ? project.probes
            .filter((probe) => probe.phase === 'post-activation')
            .map((probe) => probe.id)
        : [],
    );
    while (pending.size > 0) {
      const ready = [...pending].filter((id) =>
        (probesById.get(id)?.dependsOn ?? []).every((dependency) =>
          completed.has(dependency),
        ),
      );
      if (ready.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['probes'],
          message: `release probe dependency graph contains a cycle in ${phase}`,
        });
        break;
      }
      for (const id of ready) {
        pending.delete(id);
        completed.add(id);
      }
    }
  }
}

/** Host requirements, including the ones probes imply, have one id each. */
export function validateHostRequirementIds(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const requirementIds = new Set<string>();
  const requirements = [
    ...project.hostRequirements.map((requirement) => requirement.id),
    ...project.probes.flatMap((probe) => [
      ...(probe.availability ? [`${probe.id}-environment`] : []),
      ...(probe.prerequisites ?? []).map((requirement) => requirement.id),
    ]),
  ];
  for (const requirementId of requirements) {
    if (requirementIds.has(requirementId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['hostRequirements'],
        message: `host requirement id must be unique: ${requirementId}`,
      });
    }
    requirementIds.add(requirementId);
  }
}
