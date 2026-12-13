import { z } from 'zod';
import type { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from '../contract/commands.ts';
import type { ManagedApplicationGate } from '../contract/managed-application-gates.ts';
import { PackageScriptSchema } from '../contract/primitives.ts';
import { partBuildDependencies, partBuildId } from './managed-application-parts.ts';
import { roleGatesBesideApplication } from './managed-application-role-gates.ts';

export const ApplicationRoleScriptsSchema = z.strictObject({
  build: PackageScriptSchema.optional(),
  check: PackageScriptSchema.optional(),
  test: PackageScriptSchema.optional(),
});
export type ApplicationRoleScripts = z.infer<typeof ApplicationRoleScriptsSchema>;

export type RoleValidationRefusal = { path: (string | number)[]; message: string };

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

/** Whether the application's roles declare per-role selective component boundaries. */
export function hasPerRoleComponents(roles: readonly RoleComponentBoundary[]): boolean {
  return (
    roles.length > 0 &&
    roles.some((role) => role.inputs !== undefined || role.outputs !== undefined)
  );
}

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

interface RoleLaunchCheckInput {
  id: string;
  entrypoint: string;
  outputs?: readonly string[] | undefined;
  portEnvironmentName?: string | undefined;
  args?: readonly string[] | undefined;
  runtimeStatePaths?: readonly string[] | undefined;
  handshake?: unknown;
  interpreter?: string | undefined;
}

/** Validate per-role output containment and port-like args. */
export function roleLaunchAndBoundaryRefusals(input: {
  roles: readonly RoleLaunchCheckInput[];
  outputs: readonly string[];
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
  }
  return refusals;
}

interface RoleComponentInput {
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

/** Build one selective component and its build/gate commands per role. */
export function managedApplicationRoleComponents(input: {
  roles: readonly RoleComponentInput[];
  applicationPackageRoot: string;
  applicationBuildScript: string | undefined;
  /** The application's own gates, which run once per release; a role gate that is one runs as it. */
  applicationGates: readonly ManagedApplicationGate[];
  applicationDependencies: readonly string[];
  /** The parts that declare no build, which a role's build does not wait for. */
  buildlessParts?: ReadonlySet<string>;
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
    const { runs, collisions } = roleGatesBesideApplication(role, {
      applicationPackageRoot: input.applicationPackageRoot,
      applicationGates: input.applicationGates,
    });
    const collision = collisions[0];
    if (collision)
      throw new Error(
        `role ${role.id} gate ${collision.id} collides with the application gate of the same id`,
      );
    for (const { id, script } of runs) {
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
    const buildScript = role.scripts?.build ?? input.applicationBuildScript;
    if (buildScript === undefined) {
      throw new Error(
        `role ${role.id} has no build script (neither role.scripts.build nor application.scripts.build is declared)`,
      );
    }
    const buildId = partBuildId(role.id);
    builds[buildId] = {
      executable: 'bun',
      args: ['run', buildScript],
      cwd,
      dependsOn: partBuildDependencies(dependencies, input.buildlessParts ?? new Set()),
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
