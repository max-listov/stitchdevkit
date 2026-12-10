import {
  isScopedPortVariableKey,
  scopedPortVariableKey,
} from '../contract/port-variable.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';

/**
 * The three things this answer is made of, and nothing else.
 *
 * Structural rather than the whole `ReleaseProject`: what maps a role to the name
 * its port arrives in is the roles, the processes and the targets, so those are
 * what is asked for. A release project satisfies it as it stands.
 */
export type PlacementReadableProject = {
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

/**
 * The port variable a placed target reads, as the node files it: the role's
 * `portEnvironmentName` (or the process's first `portEnv`), scoped by the target when
 * two roles read the same name. Undefined for a target that reads none.
 */
export function placedTargetVariable(
  project: PlacementReadableProject,
  targetId: string,
): string | undefined {
  const role = project.managedApplicationRuntime?.roles.find(
    (entry) => entry.id === targetId,
  );
  const target = project.runtimeManifest?.targets.find((entry) => entry.id === targetId);
  const processName = targetProcessName(project, target);
  const bare =
    role?.portEnvironmentName ??
    project.processes.find((entry) => entry.name === processName)?.portEnv[0];
  if (bare === undefined) return undefined;
  return sharedPortVariables(project).has(bare)
    ? scopedPortVariableKey(targetId, bare)
    : bare;
}

/**
 * The issued port a route to a placed target points at.
 *
 * The passport says which role answers on a name; the node says on which port, from the
 * reservation it filed for that role's variable. A route to a role that reads no port, or a
 * release that holds no issued port for it, is refused by name: a route pointed at a guessed
 * port proxies to whoever else listens there.
 */
export function issuedPortOfPlacedTarget(input: {
  project: PlacementReadableProject;
  placement: DeclaredPlacement;
  issuedPorts: Readonly<Record<string, string>> | undefined;
}): number {
  const { placement } = input;
  const variable = requirePlacedVariable(input.project, placement);
  const port = input.issuedPorts?.[variable];
  if (port === undefined)
    throw new Error(
      `runtime-placement-port-unissued: ${placement.domain} is placed on ${placement.target}, which reads its port from ${variable}, and this release holds no port the node issued for ${variable}. The node issues ports from its state (host-apps-profile.json or --node-state-root)`,
    );
  return Number(port);
}

function requirePlacedVariable(
  project: PlacementReadableProject,
  placement: DeclaredPlacement,
): string {
  const variable = placedTargetVariable(project, placement.target);
  if (variable === undefined)
    throw new Error(
      `runtime-placement-unreadable-role: the passport places ${placement.domain} on ${placement.target} in ${placement.environment}, and nothing in this release reads a port for ${placement.target}. Declare the role's port variable — portEnvironmentName for a managed role, portEnv on the process that runs the target — or remove target from the site.`,
    );
  return variable;
}

/** A site placed on files of the release names no port: the node serves files without one. */
export function refuseServedPortOnFiles(placement: DeclaredPlacement): void {
  if (placement.servedPort === null) return;
  throw new Error(
    `runtime-placement-static-port: the passport gives ${placement.domain} port ${placement.servedPort}, and ${placement.target} is files of this release, served by the node without a port. Delete port from the site`,
  );
}

/** Every placed site that is not files reaches a role this release delivers a port to. */
export function assertPlacedSitesReadPorts(input: {
  project: PlacementReadableProject;
  placements: readonly DeclaredPlacement[];
  environment: string;
}): void {
  const targets = input.project.runtimeManifest?.targets ?? [];
  for (const placement of input.placements) {
    if (placement.environment !== input.environment) continue;
    if (targets.find((entry) => entry.id === placement.target)?.kind === 'static') {
      refuseServedPortOnFiles(placement);
      continue;
    }
    requirePlacedVariable(input.project, placement);
  }
}
