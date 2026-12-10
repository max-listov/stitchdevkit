import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';
import { descriptorInRuntimeState, wireServiceRefusals } from './wire-service.ts';
import type { WireServiceRequest } from './wire-service-contract.ts';

/**
 * Validates resolved wire services across all processes: per-process uniqueness and output
 * containment, runtime-state exclusion, cross-process service ownership, and socket environment
 * variable collisions against reserved, port, state, database, static, and sibling bindings.
 */
export function validateResolvedWireServices(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
  servicesOf: (
    process: ReleaseProjectBase['processes'][number],
  ) => readonly WireServiceRequest[] | undefined,
): void {
  if (!project.processes.some((process) => servicesOf(process)?.length)) return;
  const serviceIds = new Set<string>();
  const socketNames = new Set<string>();
  const allRuntimeStatePaths = project.processes.flatMap(
    (entry) => entry.runtimeStatePaths,
  );
  const reserved = new Set([
    APPLICATION_ACTIVATION_CONTEXT_ENV,
    'PATH',
    ...(project.environmentNames?.database ?? []),
    ...project.processes.flatMap((process) => [
      ...process.stateRootEnv,
      ...process.portEnv,
      ...Object.keys(process.statePathsEnv),
      ...Object.keys(process.environment ?? {}),
    ]),
  ]);
  for (const [index, process] of project.processes.entries()) {
    const services = servicesOf(process);
    if (!services) continue;
    const issue = (field: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path: ['processes', index, ...field], message });
    for (const refusal of wireServiceRefusals({ services, outputs: process.outputs }))
      issue(refusal.path, refusal.message);
    for (const [serviceIndex, service] of services.entries()) {
      if ('kit' in service) continue;
      if (descriptorInRuntimeState(service.descriptor, allRuntimeStatePaths))
        issue(
          ['wireServices', serviceIndex, 'descriptor'],
          'wire descriptor must be an immutable output, outside every runtime state path',
        );
      if (serviceIds.has(service.id))
        issue(
          ['wireServices', serviceIndex, 'id'],
          `wire service ${service.id} has more than one process owner`,
        );
      serviceIds.add(service.id);
      if (
        reserved.has(service.socketEnvironment) ||
        service.socketEnvironment.startsWith('DEVKIT_RELEASE_') ||
        socketNames.has(service.socketEnvironment)
      )
        issue(
          ['wireServices', serviceIndex, 'socketEnvironment'],
          `wire socket environment ${service.socketEnvironment} collides with another binding`,
        );
      socketNames.add(service.socketEnvironment);
    }
  }
}

/**
 * One process owns each service and socket variable; node-supplied names cannot be overridden. A
 * service asked for by its kit is judged when the build resolves it from the release (`servicesOf`).
 */
export function validateProcessWireServices(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
  servicesOf?: (
    process: ReleaseProjectBase['processes'][number],
  ) => readonly WireServiceRequest[] | undefined,
): void {
  const resolveServices = servicesOf ?? ((process) => process.wireServices);
  if (project.processes.some((process) => resolveServices(process)?.length)) {
    for (const [index, process] of project.processes.entries()) {
      const services = resolveServices(process);
      if (!services) continue;
      const issue = (field: (string | number)[], message: string) =>
        ctx.addIssue({ code: 'custom', path: ['processes', index, ...field], message });
      if (project.processSupervisor.runtimeBindings?.kind === 'systemd')
        issue(
          ['wireServices'],
          'process wireServices belong to systemd managed boot bindings',
        );
      if (project.processActivation.targetBindingStrategy !== 'disruptive')
        issue(
          ['wireServices'],
          'process Wire service routing requires disruptive activation; no overlapping traffic-switch capability is declared',
        );
    }
    validateResolvedWireServices(project, ctx, resolveServices);
  }
  if (
    servicesOf === undefined &&
    project.processSupervisor.runtimeBindings?.kind === 'systemd'
  ) {
    const bindings = project.processSupervisor.runtimeBindings.processes;
    validateResolvedWireServices(
      project,
      ctx,
      (process) => bindings[process.name]?.boot?.wireServices,
    );
  }
}
