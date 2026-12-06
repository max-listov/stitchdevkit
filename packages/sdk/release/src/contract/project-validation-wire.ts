import path from 'node:path';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';
import { wireServiceRefusals } from './wire-service.ts';
import type { WireServiceRequest } from './wire-service-contract.ts';

/**
 * One process owns each service and socket variable; node-supplied names cannot be overridden. A
 * service asked for by its kit is judged when the build resolves it from the release (`servicesOf`).
 */
export function validateProcessWireServices(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
  servicesOf: (
    process: ReleaseProjectBase['processes'][number],
  ) => readonly WireServiceRequest[] | undefined = (process) => process.wireServices,
): void {
  if (!project.processes.some((process) => servicesOf(process)?.length)) return;
  const serviceIds = new Set<string>();
  const socketNames = new Set<string>();
  const reserved = new Set([
    APPLICATION_ACTIVATION_CONTEXT_ENV,
    'PATH',
    'PM2_HOME',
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
    if (project.processSupervisor.id !== 'pm2')
      issue(
        ['wireServices'],
        'process wireServices requires the PM2 supervisor; systemd services belong to its managed boot contract',
      );
    if (project.processActivation.targetBindingStrategy !== 'disruptive')
      issue(
        ['wireServices'],
        'PM2 Wire service routing requires disruptive activation; no overlapping traffic-switch capability is declared',
      );
    for (const refusal of wireServiceRefusals({ services, outputs: process.outputs }))
      issue(refusal.path, refusal.message);
    for (const [serviceIndex, service] of services.entries()) {
      if ('kit' in service) continue;
      if (
        project.processes
          .flatMap((entry) => entry.runtimeStatePaths)
          .some(
            (state) =>
              service.descriptor === path.posix.normalize(state) ||
              service.descriptor.startsWith(
                `${path.posix.normalize(state).replace(/\/$/, '')}/`,
              ),
          )
      )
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
