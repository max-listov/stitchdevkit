import { z } from 'zod';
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
  managedApplicationRuntime?:
    | { roles: readonly { id: string; portEnvironmentName?: string | undefined }[] }
    | undefined;
};

/**
 * Which environment variable carries the port a placed role listens on.
 *
 * The passport places a *role* — `{ domain, environment, target, port }` — and the
 * node files ownership of a port under the *name* the repository reads it from.
 * Between those two sits a mapping the repository already wrote down: a managed
 * application's role names its port variable, and a plain project's process
 * declares `portEnv` beside the target it runs. Neither is invented here; this
 * only follows them, so the declared port and the reserved port are the same
 * number under the same name.
 *
 * A placement whose role nothing can deliver is refused rather than dropped. The
 * node would otherwise reserve a port the process never reads — the failure this
 * whole registry exists to prevent, arriving from the other end: everything
 * reports success and the role listens on whatever its own configuration said.
 */
export function declaredPortsByVariable(input: {
  project: PlacementReadableProject;
  placements: readonly DeclaredPlacement[];
  environment: string;
}): Map<string, number> {
  const roles = input.project.managedApplicationRuntime?.roles ?? [];
  const processes = input.project.processes;
  const targets = input.project.runtimeManifest?.targets ?? [];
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
    const processName =
      target?.kind === 'pm2' && typeof target.processName === 'string'
        ? target.processName
        : undefined;
    const variable =
      role?.portEnvironmentName ??
      processes.find((entry) => entry.name === processName)?.portEnv[0];
    if (variable === undefined) {
      throw new Error(
        `runtime-placement-unreadable-role: the passport places ${placement.domain} on ${placement.target}:${placement.port} in ${placement.environment}, and nothing in this release reads a port for ${placement.target}. Declare the role's port variable — portEnvironmentName for a managed role, portEnv on the process that runs the target — or remove target and port from the site.`,
      );
    }
    const existing = byVariable.get(variable);
    if (existing !== undefined && existing !== placement.port) {
      throw new Error(
        `runtime-placement-conflicting-port: ${variable} is placed on ${existing} and ${placement.port} in ${placement.environment}; one name carries one port`,
      );
    }
    byVariable.set(variable, placement.port);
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
