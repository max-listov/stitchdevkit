import { z } from 'zod';
import {
  isScopedPortVariableKey,
  scopedPortVariableKey,
} from '../contract/port-variable.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import { DeploymentReservationSchema } from './reservation-contract.ts';

export const DeploymentPortRequestsSchema = z.record(
  DeploymentReservationSchema.shape.variable,
  DeploymentReservationSchema.shape.port.nullable(),
);
export type DeploymentPortRequests = z.infer<typeof DeploymentPortRequestsSchema>;

/**
 * The three things this answer is made of, and nothing else.
 *
 * Structural rather than the whole `ReleaseProject`: what maps a role to the name
 * its port arrives in is the roles, the processes and the targets, so those are
 * what is asked for. A release project satisfies it as it stands.
 */
type PlacementReadableProject = {
  processes: readonly { name: string; portEnv: readonly string[] }[];
  runtimeManifest?:
    | { targets: readonly ({ id: string } & Record<string, unknown>)[] }
    | undefined;
  processSupervisor?:
    | {
        runtimeBindings?:
          | {
              kind: string;
              processes: Readonly<Record<string, { unit?: string | undefined }>>;
            }
          | undefined;
      }
    | undefined;
  managedApplicationRuntime?:
    | { roles: readonly { id: string; portEnvironmentName?: string | undefined }[] }
    | undefined;
  environmentNames?: { ports?: readonly string[] | undefined } | undefined;
};

function targetProcessName(
  project: PlacementReadableProject,
  target: ({ id: string } & Record<string, unknown>) | undefined,
): string | undefined {
  if (!target) return undefined;
  if (target.kind === 'pm2' && typeof target.processName === 'string') {
    return target.processName;
  }
  if (
    target.kind === 'systemd' &&
    typeof target.unit === 'string' &&
    project.processSupervisor?.runtimeBindings?.kind === 'systemd'
  ) {
    const match = Object.entries(
      project.processSupervisor.runtimeBindings.processes,
    ).find(([, binding]) => binding.unit === target.unit);
    return match?.[0];
  }
  return undefined;
}

function sharedPortVariables(project: PlacementReadableProject): Set<string> {
  const counts = new Map<string, number>();
  const roles = project.managedApplicationRuntime?.roles ?? [];
  if (roles.length > 0) {
    for (const role of roles) {
      if (role.portEnvironmentName) {
        counts.set(
          role.portEnvironmentName,
          (counts.get(role.portEnvironmentName) ?? 0) + 1,
        );
      }
    }
  } else {
    for (const process of project.processes) {
      for (const name of new Set(process.portEnv)) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
  }
  const shared = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) shared.add(name);
  }
  for (const declared of project.environmentNames?.ports ?? []) {
    if (isScopedPortVariableKey(declared)) {
      const separator = declared.indexOf(':');
      shared.add(declared.slice(separator + 1));
    }
  }
  return shared;
}

export function declaredPortsByVariable(input: {
  project: PlacementReadableProject;
  placements: readonly DeclaredPlacement[];
  environment: string;
}): Map<string, number> {
  const roles = input.project.managedApplicationRuntime?.roles ?? [];
  const processes = input.project.processes;
  const targets = input.project.runtimeManifest?.targets ?? [];
  const shared = sharedPortVariables(input.project);
  const byVariable = new Map<string, number>();
  for (const placement of input.placements) {
    if (placement.environment !== input.environment) continue;
    if (placement.port === null) {
      /* A role of files listens on no port. Any other role with none is half a placement. */
      if (targets.find((entry) => entry.id === placement.target)?.kind === 'static')
        continue;
      throw new Error(
        `runtime-placement-incomplete: the passport places ${placement.domain} on ${placement.target} in ${placement.environment} and names no port, and ${placement.target} is not a target of files in this release. A role that runs is placed on the port it listens on; a site of files names a \`static\` target.`,
      );
    }
    const role = roles.find((entry) => entry.id === placement.target);
    const target = targets.find((entry) => entry.id === placement.target);
    const processName = targetProcessName(input.project, target);
    const bareVariable =
      role?.portEnvironmentName ??
      processes.find((entry) => entry.name === processName)?.portEnv[0];
    if (bareVariable === undefined) {
      throw new Error(
        `runtime-placement-unreadable-role: the passport places ${placement.domain} on ${placement.target}:${placement.port} in ${placement.environment}, and nothing in this release reads a port for ${placement.target}. Declare the role's port variable — portEnvironmentName for a managed role, portEnv on the process that runs the target — or remove target and port from the site.`,
      );
    }
    const reservationKey = shared.has(bareVariable)
      ? scopedPortVariableKey(placement.target, bareVariable)
      : bareVariable;
    const existing = byVariable.get(reservationKey);
    if (existing !== undefined && existing !== placement.port) {
      throw new Error(
        `runtime-placement-conflicting-port: ${reservationKey} is placed on ${existing} and ${placement.port} in ${placement.environment}; one name carries one port`,
      );
    }
    byVariable.set(reservationKey, placement.port);
  }
  return byVariable;
}

/** Validate the complete mapping before the node acquires any ownership. */
export function declaredNodePortsByVariable(input: {
  project: PlacementReadableProject & { environmentNames?: { ports: readonly string[] } };
  placements: readonly DeclaredPlacement[];
  environment: string;
}): Map<string, number> {
  const ports = declaredPortsByVariable(input);
  const names = new Set(input.project.environmentNames?.ports ?? []);
  for (const variable of ports.keys()) {
    if (!names.has(variable))
      throw new Error(`runtime-placement-port-variable-undeclared: ${variable}`);
  }
  if (new Set(ports.values()).size !== ports.size)
    throw new Error(
      'runtime-placement-conflicting-variables: one port cannot have two owners',
    );
  return ports;
}

/** Null asks the node to allocate a port for the declaration. */
export function deploymentPortRequests(
  input: Parameters<typeof declaredNodePortsByVariable>[0],
): DeploymentPortRequests {
  const placed = declaredNodePortsByVariable(input);
  return DeploymentPortRequestsSchema.parse(
    Object.fromEntries(
      (input.project.environmentNames?.ports ?? []).map((name) => [
        name,
        placed.get(name) ?? null,
      ]),
    ),
  );
}
