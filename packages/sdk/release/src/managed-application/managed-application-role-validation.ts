import { normalizePosixPath } from '../../../src/posix-path.ts';
import { isCanonicalRelativePosixPath } from '../contract/paths.ts';
import type { ManagedApplicationPart } from './managed-application-parts.ts';
import {
  hasPerRoleComponents,
  type RoleComponentBoundary,
  type RoleValidationRefusal,
} from './managed-application-role-components.ts';

const canonicalRelative = (value: string) =>
  normalizePosixPath(value).replace(/\/+$/, '');

const outputsOverlap = (left: string, right: string) => {
  const a = canonicalRelative(left);
  const b = canonicalRelative(right);
  return (
    a === '.' || b === '.' || a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)
  );
};

/** Return every distinct directed cycle in `graph` as a closed path `[a, ..., a]`. */
function findDirectedGraphCycles(
  graph: ReadonlyMap<string, readonly string[]>,
): string[][] {
  const visited = new Set<string>();
  const visiting: string[] = [];
  const reported = new Set<string>();
  const cycles: string[][] = [];
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    const cycleAt = visiting.indexOf(id);
    if (cycleAt >= 0) {
      const cycle = [...visiting.slice(cycleAt), id];
      const key = [...cycle.slice(0, -1)].sort().join(',');
      if (!reported.has(key)) {
        reported.add(key);
        cycles.push(cycle);
      }
      return;
    }
    visiting.push(id);
    for (const dep of graph.get(id) ?? []) visit(dep);
    visiting.pop();
    visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
  return cycles;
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
    if (!isCanonicalRelativePosixPath(statePath)) {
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
  for (const cycle of findDirectedGraphCycles(graph))
    add(`role dependency cycle: ${cycle.join(' -> ')}`);
  return refusals;
}

/**
 * Validate build script ownership between `application.scripts.build` and per-role `role.scripts.build`.
 * Single-component releases require `application.scripts.build`. Per-role releases refuse an unused
 * `application.scripts.build` when every role declares its own `scripts.build`, and refuse omitting
 * `application.scripts.build` when any role lacks its own `scripts.build`.
 */
export function roleBuildRefusals(input: {
  roles: readonly RoleComponentBoundary[];
  applicationBuildScript: string | undefined;
}): RoleValidationRefusal[] {
  const perRole = hasPerRoleComponents(input.roles);
  if (!perRole) {
    if (input.applicationBuildScript === undefined) {
      return [
        {
          path: ['scripts', 'build'],
          message:
            'managed application scripts.build is required unless roles declare per-role component boundaries with their own scripts.build',
        },
      ];
    }
    return [];
  }
  const rolesWithoutOwnBuild = input.roles.filter(
    (role) => role.scripts?.build === undefined,
  );
  if (input.applicationBuildScript !== undefined && rolesWithoutOwnBuild.length === 0) {
    return [
      {
        path: ['scripts', 'build'],
        message:
          'managed application scripts.build is never run when every role declares its own scripts.build; omit application.scripts.build',
      },
    ];
  }
  if (input.applicationBuildScript === undefined && rolesWithoutOwnBuild.length > 0) {
    return rolesWithoutOwnBuild.map((role) => ({
      path: ['roles', input.roles.indexOf(role), 'scripts', 'build'],
      message: `role ${role.id} omits scripts.build and application.scripts.build is not declared; declare scripts.build on role ${role.id} or a fallback on application.scripts.build`,
    }));
  }
  return [];
}

/** Validate per-role component boundaries, output isolation and component dependency graph. */
export function roleComponentRefusals(input: {
  applicationId: string;
  roles: readonly RoleComponentBoundary[];
  parts: readonly ManagedApplicationPart[];
}): RoleValidationRefusal[] {
  const refusals: RoleValidationRefusal[] = [];
  if (!hasPerRoleComponents(input.roles)) {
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

  for (const cycle of findDirectedGraphCycles(graph)) {
    refusals.push({
      path: ['roles'],
      message: `role component dependency cycle: ${cycle.join(' -> ')}`,
    });
  }
  return refusals;
}
