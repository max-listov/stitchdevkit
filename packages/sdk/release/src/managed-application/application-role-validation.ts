import { scopedPortVariableKey } from '../contract/port-variable.ts';
import type { ApplicationRole, ResolvedApplicationRole } from './application-role.ts';
import {
  roleDependencyRefusals,
  roleLaunchAndBoundaryRefusals,
  runtimeStatePathRefusals,
} from './managed-application-role-components.ts';

export type ApplicationRoleRefusal = { path: (string | number)[]; message: string };

/**
 * Everything a set of roles can be wrong about, checked where it is written.
 *
 * Each of these becomes a wrong answer rather than a crash if it survives to
 * runtime: two roles on one unit overwrite each other's supervision, two roles
 * writing the same log file cannot be attributed, and a route pointing at a
 * role nobody declared is a domain sending traffic to nothing.
 *
 * Separate roles may share a `portEnvironmentName` (for example two services
 * that both read `PORT`): each role runs in its own process with its own
 * target-scoped port reservation (`<roleId>:PORT`).
 */
export function applicationRoleRefusals(input: {
  roles: readonly ApplicationRole[];
  outputs: readonly string[];
  supervision: 'pm2' | 'systemd';
  routeTargetIds: readonly string[];
  staticTargetIds?: readonly string[];
}): ApplicationRoleRefusal[] {
  const refusals: ApplicationRoleRefusal[] = [];
  if (input.roles.length === 0) return refusals;
  const declared = (values: readonly (string | null | undefined)[]) =>
    values.filter((value): value is string => typeof value === 'string');
  const duplicates = (values: readonly string[]) =>
    [...new Set(values.filter((value, index) => values.indexOf(value) !== index))].sort();

  for (const duplicate of duplicates(input.roles.map((role) => role.id))) {
    refusals.push({ path: ['roles'], message: `role ${duplicate} is declared twice` });
  }
  refusals.push(
    ...roleLaunchAndBoundaryRefusals({
      roles: input.roles,
      outputs: input.outputs,
      supervision: input.supervision,
    }),
  );
  for (const duplicate of duplicates(declared(input.roles.map((role) => role.unit)))) {
    refusals.push({
      path: ['roles'],
      message: `${duplicate} is the unit of more than one role`,
    });
  }
  const logOwners = new Map<string, string>();
  for (const role of input.roles) {
    if (!role.logs) continue;
    for (const logPath of [role.logs.out, role.logs.error, role.logs.combined]) {
      const owner = logOwners.get(logPath);
      if (owner !== undefined && owner !== role.id) {
        refusals.push({
          path: ['roles'],
          message: `log path ${logPath} is declared by both ${owner} and ${role.id}: each role writes its own log files`,
        });
      } else {
        logOwners.set(logPath, role.id);
      }
    }
  }
  if (input.supervision === 'systemd' && input.roles.length > 1) {
    for (const role of input.roles) {
      if (!role.unit) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} declares no unit: with more than one role the node cannot supervise them all as one service`,
        });
      }
      if (!role.readiness) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} declares no readiness: a supervised unit that proves nothing came up is a unit nobody can call failed`,
        });
      }
    }
  }
  const roleIds = new Set(input.roles.map((role) => role.id));
  const staticTargetIds = new Set(input.staticTargetIds ?? []);
  for (const targetId of [...new Set(input.routeTargetIds)].sort()) {
    if (!roleIds.has(targetId) && !staticTargetIds.has(targetId)) {
      refusals.push({
        path: ['routes'],
        message:
          staticTargetIds.size === 0
            ? `route target ${targetId} names no declared role`
            : `route target ${targetId} names no declared role or static target`,
      });
    }
  }
  refusals.push(
    ...runtimeStatePathRefusals({
      paths: input.roles.flatMap((role) => role.runtimeStatePaths ?? []),
      outputs: input.outputs,
      entrypoints: input.roles.map((role) => role.entrypoint),
      issuePath: ['roles'],
    }),
    ...roleDependencyRefusals(input.roles),
  );
  return refusals;
}

/**
 * What the exclusive resources of the resolved roles cannot be: held by two roles, or declared the
 * wrong way for the supervision that stops them.
 */
export function exclusiveResourceRefusals(input: {
  roles: readonly ResolvedApplicationRole[];
  supervision: 'pm2' | 'systemd';
}): ApplicationRoleRefusal[] {
  const refusals: ApplicationRoleRefusal[] = [];
  const seen = new Map<string, string>();
  for (const role of input.roles) {
    if (!role.exclusive) continue;
    const holder = seen.get(role.exclusive.resource);
    if (holder !== undefined)
      refusals.push({
        path: ['roles'],
        message: `roles ${holder} and ${role.id} both hold the exclusive resource ${role.exclusive.resource}: one resource has one holder`,
      });
    seen.set(role.exclusive.resource, role.id);
    if (input.supervision === 'pm2' && !role.exclusive.stopExit)
      refusals.push({
        path: ['roles'],
        message: `role ${role.id} holds the exclusive resource ${role.exclusive.resource} and declares no stopExit: its predecessor must be proven gone by a stop that exits by a declared code, and a deleted name proves nothing`,
      });
    if (input.supervision === 'systemd' && role.exclusive.stopExit)
      refusals.push({
        path: ['roles'],
        message: `role ${role.id} declares stopExit and runs under a systemd unit, which states its own exit policy`,
      });
  }
  return refusals;
}

/**
 * The port reservation keys a set of roles asks the node to fill, in declaration order.
 *
 * A variable name declared by one role keeps its bare name (`WEB_PORT`, `PORT`). A variable
 * name shared by two or more roles becomes target-scoped (`<roleId>:PORT`) so each role owns
 * its own node reservation and receives its own value under the bare `PORT` variable.
 */
export function applicationRolePortNames(
  roles: readonly ResolvedApplicationRole[],
): string[] {
  const counts = new Map<string, number>();
  for (const role of roles) {
    if (role.portEnvironmentName === null) continue;
    counts.set(role.portEnvironmentName, (counts.get(role.portEnvironmentName) ?? 0) + 1);
  }
  return roles.flatMap((role) => {
    if (role.portEnvironmentName === null) return [];
    return (counts.get(role.portEnvironmentName) ?? 0) > 1
      ? [scopedPortVariableKey(role.id, role.portEnvironmentName)]
      : [role.portEnvironmentName];
  });
}
