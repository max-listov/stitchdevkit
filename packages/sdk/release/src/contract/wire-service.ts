import path from 'node:path';
import type { WireService } from './wire-service-contract.ts';

/**
 * What a list of services gets wrong on its own. A service asked for by its kit is judged once the
 * release that installs the kit resolves it; here only a kit asked for twice is refused.
 */
export function wireServiceRefusals(input: {
  services: readonly (WireService | { kit: string })[];
  outputs: readonly string[];
}): Array<{ path: (string | number)[]; message: string }> {
  const ids = new Set<string>();
  const names = new Set<string>();
  const kits = new Set<string>();
  const issues: Array<{ path: (string | number)[]; message: string }> = [];
  input.services.forEach((service, index) => {
    if ('kit' in service) {
      if (kits.has(service.kit))
        issues.push({
          path: ['wireServices', index, 'kit'],
          message: `the service of ${service.kit} is declared twice`,
        });
      kits.add(service.kit);
      return;
    }
    if (ids.has(service.id))
      issues.push({
        path: ['wireServices', index, 'id'],
        message: `wire service ${service.id} is declared twice`,
      });
    ids.add(service.id);
    if (names.has(service.socketEnvironment))
      issues.push({
        path: ['wireServices', index, 'socketEnvironment'],
        message: `two wire services name ${service.socketEnvironment} for their socket`,
      });
    names.add(service.socketEnvironment);
    if (
      !input.outputs.some(
        (output) =>
          service.descriptor === output || service.descriptor.startsWith(`${output}/`),
      )
    )
      issues.push({
        path: ['wireServices', index, 'descriptor'],
        message: `the descriptor of ${service.id} must belong to a declared output`,
      });
  });
  return issues;
}

/** Whether a wire descriptor is one of the runtime state paths or lies under one. */
export function descriptorInRuntimeState(
  descriptor: string,
  runtimeStatePaths: readonly string[],
): boolean {
  return runtimeStatePaths.some(
    (state) =>
      descriptor === path.posix.normalize(state) ||
      descriptor.startsWith(`${path.posix.normalize(state).replace(/\/$/, '')}/`),
  );
}
