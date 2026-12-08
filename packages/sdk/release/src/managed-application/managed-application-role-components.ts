import { z } from 'zod';
import type { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from '../contract/commands.ts';
import {
  CanonicalRelativePosixPathSchema,
  isCanonicalRelativePosixPath,
  normalizePosixPath,
} from '../contract/paths.ts';
import { type ManagedApplicationPart, partBuildId } from './managed-application-parts.ts';

const PackageScriptSchema = z.string().regex(/^[a-zA-Z0-9:_-]+$/);

export const ApplicationRoleScriptsSchema = z.strictObject({
  build: PackageScriptSchema,
  check: PackageScriptSchema.optional(),
  test: PackageScriptSchema.optional(),
});
export type ApplicationRoleScripts = z.infer<typeof ApplicationRoleScriptsSchema>;

export function isCanonicalRelativeRuntimeStatePath(value: string): boolean {
  return isCanonicalRelativePosixPath(value);
}

/** A canonical normalized POSIX relative path without leading/trailing slashes or dot segments. */
export const CanonicalRuntimeStatePathSchema = CanonicalRelativePosixPathSchema;

export type RoleValidationRefusal = { path: (string | number)[]; message: string };

/** Detect port flags or bare port numbers in launcher arguments when `portEnvironmentName` is declared. */
export function portLikeRoleArguments(args: readonly string[]): string[] {
  const found: string[] = [];
  for (const [index, argument] of args.entries()) {
    const joined = argument.match(/^(?:-p|--port)[=:](\d{1,5})$/);
    if (joined) {
      found.push(argument);
      continue;
    }
    if (/^(?:-p|--port)$/.test(argument)) {
      const next = args[index + 1];
      if (next !== undefined && /^\d{1,5}$/.test(next)) found.push(`${argument} ${next}`);
      continue;
    }
    const previous = args[index - 1];
    if (previous !== undefined && /^(?:-p|--port)$/.test(previous)) continue;
    if (/^\d{2,5}$/.test(argument) && Number(argument) >= 1 && Number(argument) <= 65_535)
      found.push(argument);
  }
  return found;
}

/** Validate declared runtimeStatePaths against outputs, entrypoints, duplicates and overlaps. */
export function runtimeStatePathRefusals(input: {
  paths: readonly string[];
  outputs: readonly string[];
  entrypoints: readonly string[];
  issuePath: (string | number)[];
}): RoleValidationRefusal[] {
  const refusals: RoleValidationRefusal[] = [];
  const add = (message: string) => refusals.push({ path: input.issuePath, message });
  const seen = new Set<string>();
  const validPaths: string[] = [];
  for (const statePath of input.paths) {
    if (!isCanonicalRelativeRuntimeStatePath(statePath)) {
      add(
        `runtime state path must be a canonical normalized POSIX relative path: ${statePath}`,
      );
      continue;
    }
    if (seen.has(statePath)) {
      add(`runtime state path must be unique: ${statePath}`);
      continue;
    }
    seen.add(statePath);
    validPaths.push(statePath);
    if (!input.outputs.some((output) => statePath.startsWith(`${output}/`)))
      add(
        `runtime state path must be strictly nested inside a declared output: ${statePath}`,
      );
    if (
      input.entrypoints.some((ep) => ep === statePath || ep.startsWith(`${statePath}/`))
    )
      add(`role entrypoint cannot be inside runtime state path: ${statePath}`);
  }
  const sorted = [...validPaths].sort();
  for (const [index, earlier] of sorted.entries())
    for (const candidate of sorted.slice(index + 1))
      if (candidate.startsWith(`${earlier}/`))
        add(`runtime state paths cannot overlap: ${earlier}, ${candidate}`);
  return refusals;
}

/** Validate `dependsOn` references across roles for duplicates, unknown targets, self-loops and cycles. */
export function roleDependencyRefusals(
  roles: readonly { id: string; dependsOn?: readonly string[] | undefined }[],
): RoleValidationRefusal[] {
  const refusals: RoleValidationRefusal[] = [];
  const add = (message: string) => refusals.push({ path: ['roles'], message });
  const roleIds = new Set(roles.map((role) => role.id));
  const graph = new Map<string, string[]>();
  for (const role of roles) {
    const seen = new Set<string>();
    const edges: string[] = [];
    for (const depId of role.dependsOn ?? []) {
      if (seen.has(depId)) {
        add(`role ${role.id} lists dependency ${depId} more than once`);
        continue;
      }
      seen.add(depId);
      if (depId === role.id) add(`role ${role.id} cannot depend on itself`);
      else if (!roleIds.has(depId))
        add(`role ${role.id} depends on unknown role ${depId}`);
      else edges.push(depId);
    }
    if (!graph.has(role.id)) graph.set(role.id, edges);
  }
  const visited = new Set<string>();
  const visiting: string[] = [];
  const reportedCycles = new Set<string>();
  const visit = (roleId: string): void => {
    if (visited.has(roleId)) return;
    const cycleAt = visiting.indexOf(roleId);
    if (cycleAt >= 0) {
      const cycle = [...visiting.slice(cycleAt), roleId];
      const key = [...cycle.slice(0, -1)].sort().join(',');
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key);
        add(`role dependency cycle: ${cycle.join(' -> ')}`);
      }
      return;
    }
    visiting.push(roleId);
    for (const depId of graph.get(roleId) ?? []) visit(depId);
    visiting.pop();
    visited.add(roleId);
  };
  for (const roleId of graph.keys()) visit(roleId);
  return refusals;
}

export interface RoleComponentBoundary {
  id: string;
  inputs?: readonly string[] | undefined;
  outputs?: readonly string[] | undefined;
  scripts?: ApplicationRoleScripts | undefined;
  componentDependencies?: readonly string[] | undefined;
  packageRoot?: string | undefined;
  resourceLimits?: unknown;
  componentProbes?: readonly string[] | undefined;
}

const canonicalRelative = (value: string) =>
  normalizePosixPath(value).replace(/\/+$/, '');

const outputsOverlap = (left: string, right: string) => {
  const a = canonicalRelative(left);
  const b = canonicalRelative(right);
  return (
    a === '.' || b === '.' || a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)
  );
};

/** Whether the application's roles declare per-role selective component boundaries. */
export function hasPerRoleComponents(roles: readonly RoleComponentBoundary[]): boolean {
  return (
    roles.length > 0 &&
    roles.some((role) => role.inputs !== undefined || role.outputs !== undefined)
  );
}

/** Validate per-role component boundaries, output isolation and component dependency graph. */
export function roleComponentRefusals(input: {
  applicationId: string;
  roles: readonly RoleComponentBoundary[];
  parts: readonly ManagedApplicationPart[];
}): RoleValidationRefusal[] {
  const refusals: RoleValidationRefusal[] = [];
  const perRole = hasPerRoleComponents(input.roles);
  if (!perRole) {
    input.roles.forEach((role, index) => {
      if (role.componentDependencies && role.componentDependencies.length > 0) {
        refusals.push({
          path: ['roles', index, 'componentDependencies'],
          message: `role ${role.id} declares componentDependencies without per-role inputs and outputs`,
        });
      }
      if (role.scripts !== undefined) {
        refusals.push({
          path: ['roles', index, 'scripts'],
          message: `role ${role.id} declares scripts without per-role inputs and outputs`,
        });
      }
      if (role.resourceLimits !== undefined) {
        refusals.push({
          path: ['roles', index, 'resourceLimits'],
          message: `role ${role.id} declares resourceLimits without per-role inputs and outputs`,
        });
      }
      if (role.componentProbes && role.componentProbes.length > 0) {
        refusals.push({
          path: ['roles', index, 'componentProbes'],
          message: `role ${role.id} declares componentProbes without per-role inputs and outputs`,
        });
      }
    });
    return refusals;
  }

  const partIds = new Set(input.parts.map((part) => part.id));
  const roleIds = new Set(input.roles.map((role) => role.id));
  const componentIds = new Set([...partIds, ...roleIds]);

  input.roles.forEach((role, index) => {
    if (role.inputs === undefined || role.outputs === undefined) {
      refusals.push({
        path: ['roles', index],
        message: `role ${role.id} omits inputs/outputs while sibling roles declare per-role component boundaries; declare inputs and outputs on every role or on none`,
      });
    }
    if (partIds.has(role.id)) {
      refusals.push({
        path: ['roles', index, 'id'],
        message: `role ${role.id} collides with managed application part ${role.id}`,
      });
    }
  });

  const ownedOutputs: { owner: string; output: string }[] = [];
  input.roles.forEach((role, index) => {
    (role.outputs ?? []).forEach((output, outputIndex) => {
      const clash = ownedOutputs.find((entry) => outputsOverlap(entry.output, output));
      if (clash) {
        refusals.push({
          path: ['roles', index, 'outputs', outputIndex],
          message: `role ${role.id} output ${output} overlaps ${clash.output} of ${clash.owner}`,
        });
      }
      ownedOutputs.push({ owner: role.id, output });
    });
  });

  const graph = new Map<string, string[]>();
  for (const part of input.parts) {
    graph.set(part.id, [...part.dependencies]);
    for (const dep of part.dependencies) {
      if (!componentIds.has(dep)) {
        refusals.push({
          path: ['parts'],
          message: `managed application part ${part.id} depends on ${dep}, which is not a declared role or part component`,
        });
      }
    }
  }

  input.roles.forEach((role, index) => {
    const seen = new Set<string>();
    const edges: string[] = [];
    for (const dep of role.componentDependencies ?? []) {
      if (seen.has(dep)) {
        refusals.push({
          path: ['roles', index, 'componentDependencies'],
          message: `role ${role.id} lists component dependency ${dep} more than once`,
        });
        continue;
      }
      seen.add(dep);
      if (dep === role.id) {
        refusals.push({
          path: ['roles', index, 'componentDependencies'],
          message: `role ${role.id} cannot depend on its own component`,
        });
      } else if (!componentIds.has(dep)) {
        refusals.push({
          path: ['roles', index, 'componentDependencies'],
          message: `role ${role.id} depends on undeclared component ${dep}`,
        });
      } else {
        edges.push(dep);
      }
    }
    if (!graph.has(role.id)) graph.set(role.id, edges);
  });

  const visited = new Set<string>();
  const visiting: string[] = [];
  const reportedCycles = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    const cycleAt = visiting.indexOf(id);
    if (cycleAt >= 0) {
      const cycle = [...visiting.slice(cycleAt), id];
      const key = [...cycle.slice(0, -1)].sort().join(',');
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key);
        refusals.push({
          path: ['roles'],
          message: `role component dependency cycle: ${cycle.join(' -> ')}`,
        });
      }
      return;
    }
    visiting.push(id);
    for (const dep of graph.get(id) ?? []) visit(dep);
    visiting.pop();
    visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
  return refusals;
}

export interface RoleLaunchCheckInput {
  id: string;
  entrypoint: string;
  outputs?: readonly string[] | undefined;
  portEnvironmentName?: string | undefined;
  args?: readonly string[] | undefined;
  runtimeStatePaths?: readonly string[] | undefined;
  stopExitPolicy?: unknown;
  restart?: unknown;
  interpreter?: string | undefined;
  interpreterArgs?: readonly string[] | undefined;
}

/** Validate per-role output containment, port-like args and supervisor-specific launch fields. */
export function roleLaunchAndBoundaryRefusals(input: {
  roles: readonly RoleLaunchCheckInput[];
  outputs: readonly string[];
  supervision: 'pm2' | 'systemd';
}): RoleValidationRefusal[] {
  const refusals: RoleValidationRefusal[] = [];
  for (const role of input.roles) {
    if (role.portEnvironmentName !== undefined && role.args !== undefined) {
      const carried = portLikeRoleArguments(role.args);
      if (carried.length > 0) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} reads its port from ${role.portEnvironmentName} and declares port-like arguments (${carried.join(', ')}): remove the port argument so the port arrives in ${role.portEnvironmentName}`,
        });
      }
    }
    if (role.outputs !== undefined && role.runtimeStatePaths?.length) {
      for (const statePath of role.runtimeStatePaths) {
        if (!role.outputs.some((output) => statePath.startsWith(`${output}/`))) {
          refusals.push({
            path: ['roles'],
            message: `role ${role.id} runtime state path ${statePath} must be strictly nested inside that role's declared outputs`,
          });
        }
      }
    }
    if (
      input.supervision === 'pm2' &&
      role.interpreterArgs !== undefined &&
      role.interpreter === undefined
    ) {
      refusals.push({
        path: ['roles'],
        message: `role ${role.id} declares interpreterArgs without interpreter`,
      });
    }
    if (input.supervision === 'systemd') {
      if (role.stopExitPolicy !== undefined) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} declares stopExitPolicy, which is a PM2 stop contract; systemd owns its unit exit policy`,
        });
      }
      if (role.restart !== undefined) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} declares restart, which is a PM2 restart policy; systemd units use runtime.policy.restart`,
        });
      }
    }
  }
  return refusals;
}

export interface RoleComponentInput {
  id: string;
  processName: string;
  packageRoot?: string | undefined;
  inputs: readonly string[];
  outputs: readonly string[];
  scripts?: ApplicationRoleScripts | undefined;
  componentDependencies?: readonly string[] | undefined;
  resourceLimits?:
    | {
        gates?: z.infer<typeof BuildResourceLimitsSchema> | undefined;
        builds?: z.infer<typeof BuildResourceLimitsSchema> | undefined;
      }
    | undefined;
  probes?: readonly string[] | undefined;
}

function roleComponentGateEntries(role: {
  id: string;
  scripts?: ApplicationRoleScripts | undefined;
}): { id: string; script: string }[] {
  const entries: { id: string; script: string }[] = [];
  if (role.scripts?.check)
    entries.push({ id: `${role.id}-check`, script: role.scripts.check });
  if (role.scripts?.test)
    entries.push({ id: `${role.id}-test`, script: role.scripts.test });
  return entries.sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
}

/** Declared gate ids for one per-role component, sorted canonically. */
export function roleComponentGateIds(role: {
  id: string;
  scripts?: ApplicationRoleScripts | undefined;
}): string[] {
  return roleComponentGateEntries(role).map((entry) => entry.id);
}

/** Build one selective component and its build/gate commands per role. */
export function managedApplicationRoleComponents(input: {
  roles: readonly RoleComponentInput[];
  applicationPackageRoot: string;
  applicationBuildScript: string;
  applicationDependencies: readonly string[];
  gateExecution?: 'source' | 'target' | undefined;
  resourceLimits?: {
    gates?: z.infer<typeof BuildResourceLimitsSchema> | undefined;
    builds?: z.infer<typeof BuildResourceLimitsSchema> | undefined;
  };
}) {
  const gates: Record<string, ReleaseGateCommand> = {};
  const builds: Record<string, ReleaseBuildCommand> = {};
  const gateExecution = input.gateExecution ? { execution: input.gateExecution } : {};

  const components = input.roles.map((role) => {
    const effectiveGateLimits = role.resourceLimits?.gates ?? input.resourceLimits?.gates;
    const effectiveBuildLimits =
      role.resourceLimits?.builds ?? input.resourceLimits?.builds;
    const gateLimits = effectiveGateLimits
      ? { buildResourceLimits: effectiveGateLimits }
      : {};
    const buildLimits = effectiveBuildLimits
      ? { buildResourceLimits: effectiveBuildLimits }
      : {};
    const cwd = role.packageRoot ?? input.applicationPackageRoot;
    const dependencies = [
      ...new Set([
        ...input.applicationDependencies,
        ...(role.componentDependencies ?? []),
      ]),
    ].sort();
    const roleGates: string[] = [];
    for (const { id, script } of roleComponentGateEntries(role)) {
      gates[id] = {
        executable: 'bun',
        args: ['run', script],
        cwd,
        phase: 'validate',
        dependsOn: [],
        ...gateLimits,
        ...gateExecution,
      };
      roleGates.push(id);
    }
    const buildId = partBuildId(role.id);
    builds[buildId] = {
      executable: 'bun',
      args: ['run', role.scripts?.build ?? input.applicationBuildScript],
      cwd,
      dependsOn: dependencies.map(partBuildId),
      ...buildLimits,
    };
    const probes = [...new Set(role.probes ?? [])].sort();
    return {
      id: role.id,
      inputs: [...role.inputs],
      dependencies,
      gates: roleGates.sort(),
      builds: [buildId],
      outputs: [...role.outputs].sort(),
      processes: [role.processName],
      probes,
    };
  });
  return { components, commands: { gates, builds } };
}
