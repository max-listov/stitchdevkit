import { canonicalJson } from '../../../src/index.ts';
import type { BuildResourceLimits } from '../build/build-resource-limits.ts';
import type { ReleaseGateCommand } from '../contract/commands.ts';
import {
  type ManagedApplicationGate,
  optionalComponentGates,
} from '../contract/managed-application-gates.ts';

/** What a role declares for its own gates. */
export interface RoleGateDeclaration {
  id: string;
  packageRoot?: string | undefined;
  scripts?: { check?: string | undefined; test?: string | undefined } | undefined;
  resourceLimits?: { gates?: BuildResourceLimits | undefined } | undefined;
}

/** Where the application's own gates run and what they run. */
export interface ApplicationGateContext {
  applicationPackageRoot: string;
  applicationGates: readonly ManagedApplicationGate[];
}

/** Every gate id a role's declaration names, whether or not it runs as the role's own. */
export function roleComponentGateIds(role: RoleGateDeclaration): string[] {
  return optionalComponentGates(role.id, role.scripts)
    .map((gate) => gate.id)
    .sort();
}

/**
 * A role's gates beside the application's own.
 *
 * A role gate that runs the same script in the same package as an application gate is that
 * gate: it already runs once per release, so the role does not run it a second time (a role
 * preset declares `check` and `test` by default, which in a single-package application are the
 * application's). A role gate under the id of an application gate that runs something else
 * cannot run beside it, and is returned as a collision for the declaration to refuse.
 */
export function roleGatesBesideApplication(
  role: RoleGateDeclaration,
  context: ApplicationGateContext,
): {
  runs: ManagedApplicationGate[];
  /** Role gates that run as an application gate, with the id they run under. */
  merged: { role: ManagedApplicationGate; applicationGateId: string }[];
  collisions: ManagedApplicationGate[];
} {
  const cwd = role.packageRoot ?? context.applicationPackageRoot;
  const runs: ManagedApplicationGate[] = [];
  const merged: { role: ManagedApplicationGate; applicationGateId: string }[] = [];
  const collisions: ManagedApplicationGate[] = [];
  for (const gate of optionalComponentGates(role.id, role.scripts)) {
    const application =
      cwd === context.applicationPackageRoot
        ? context.applicationGates.find((candidate) => candidate.script === gate.script)
        : undefined;
    if (application) merged.push({ role: gate, applicationGateId: application.id });
    else if (context.applicationGates.some((candidate) => candidate.id === gate.id))
      collisions.push(gate);
    else runs.push(gate);
  }
  return {
    runs: runs.sort((left, right) => (left.id < right.id ? -1 : 1)),
    merged,
    collisions,
  };
}

/**
 * The limits each application gate runs under once role gates have merged into it.
 *
 * A merged gate keeps the application's gate limits; when the application declares none, it takes
 * the limits of the role that does, so a role that bounded its check does not lose the bound by
 * running as the application's. Two declared limits that differ for one gate cannot both hold and
 * are returned as conflicts for the declaration to refuse; nothing is dropped silently.
 */
export function mergedApplicationGateLimits(input: {
  roles: readonly RoleGateDeclaration[];
  context: ApplicationGateContext;
  applicationGateLimits: BuildResourceLimits | undefined;
}): {
  limits: Map<string, BuildResourceLimits>;
  conflicts: {
    roleId: string;
    roleGateId: string;
    applicationGateId: string;
    message: string;
  }[];
} {
  const limits = new Map<string, BuildResourceLimits>();
  const owners = new Map<string, string>();
  const conflicts: {
    roleId: string;
    roleGateId: string;
    applicationGateId: string;
    message: string;
  }[] = [];
  for (const role of input.roles) {
    const roleLimits = role.resourceLimits?.gates;
    if (roleLimits === undefined) continue;
    for (const { role: gate, applicationGateId } of roleGatesBesideApplication(
      role,
      input.context,
    ).merged) {
      const declared = input.applicationGateLimits ?? limits.get(applicationGateId);
      const owner = input.applicationGateLimits
        ? 'the application (resourceLimits.gates)'
        : `role ${owners.get(applicationGateId)}`;
      if (declared === undefined) {
        limits.set(applicationGateId, roleLimits);
        owners.set(applicationGateId, role.id);
      } else if (canonicalJson(declared) !== canonicalJson(roleLimits)) {
        conflicts.push({
          roleId: role.id,
          roleGateId: gate.id,
          applicationGateId,
          message: `role ${role.id} gate ${gate.id} runs as the application gate ${applicationGateId}, and its gate limits ${canonicalJson(roleLimits)} differ from ${canonicalJson(declared)} declared by ${owner}; declare the gate limit once, on the application (resourceLimits.gates)`,
        });
      }
    }
  }
  return { limits, conflicts };
}

/** Refusals of per-role gates that cannot run beside the application's own gates. */
export function roleGateRefusals(input: {
  roles: readonly RoleGateDeclaration[];
  context: ApplicationGateContext;
  applicationGateLimits: BuildResourceLimits | undefined;
}): { path: (string | number)[]; message: string }[] {
  const refusals: { path: (string | number)[]; message: string }[] = [];
  input.roles.forEach((role, index) => {
    for (const gate of roleGatesBesideApplication(role, input.context).collisions)
      refusals.push({
        path: ['roles', index, 'scripts'],
        message: `role ${role.id} gate ${gate.id} runs ${gate.script} and collides with the application gate ${gate.id}, which runs once per release; give the role an id other than the application's`,
      });
  });
  for (const conflict of mergedApplicationGateLimits(input).conflicts)
    refusals.push({
      path: [
        'roles',
        input.roles.findIndex((role) => role.id === conflict.roleId),
        'resourceLimits',
      ],
      message: conflict.message,
    });
  return refusals;
}

/** The application's gate commands, each under the limits its merged role gates leave it. */
export function applicationGatesWithMergedRoleLimits(
  gates: Readonly<Record<string, ReleaseGateCommand>>,
  input: Parameters<typeof mergedApplicationGateLimits>[0],
): Record<string, ReleaseGateCommand> {
  const { limits } = mergedApplicationGateLimits(input);
  return Object.fromEntries(
    Object.entries(gates).map(([id, gate]) => {
      const roleLimits = limits.get(id);
      return [id, roleLimits ? { ...gate, buildResourceLimits: roleLimits } : gate];
    }),
  );
}
