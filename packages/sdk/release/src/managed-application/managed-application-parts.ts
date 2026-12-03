import { z } from 'zod';
import type { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from '../contract/commands.ts';
import { RelativePathSchema } from '../contract/paths.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const PackageScriptSchema = z.string().regex(/^[a-zA-Z0-9:_-]+$/);

/**
 * A part of a managed application that no process runs: a static bundle the routes serve, a
 * library the server imports. It is a component of its own, so a change to it rebuilds it alone
 * and restarts nothing, and its outputs are never the outputs of a process.
 */
export const ManagedApplicationPartSchema = z.strictObject({
  id: IdentifierSchema,
  /** Where its scripts run; the application's package root when absent. */
  packageRoot: RelativePathSchema.optional(),
  inputs: z.array(z.string().min(1)).min(1),
  /** Other parts, or the application itself, whose change selects this part too. */
  dependencies: z.array(IdentifierSchema).default([]),
  outputs: z.array(RelativePathSchema).min(1),
  scripts: z.strictObject({
    build: PackageScriptSchema,
    check: PackageScriptSchema.optional(),
    test: PackageScriptSchema.optional(),
  }),
});
export type ManagedApplicationPart = z.infer<typeof ManagedApplicationPartSchema>;

type PartRefusal = { path: (string | number)[]; message: string };

const nested = (outer: string, inner: string) =>
  outer === inner || inner.startsWith(`${outer}/`);

/**
 * What a declaration of parts cannot mean: a part named like the application or like another
 * part, a dependency on nothing declared, and an output two components would both ship — the
 * same path, or one inside the other, which would put one component's bytes in another's.
 */
export function managedApplicationPartRefusals(input: {
  applicationId: string;
  applicationOutputs: readonly string[];
  applicationDependencies: readonly string[];
  parts: readonly ManagedApplicationPart[];
}): PartRefusal[] {
  const refusals: PartRefusal[] = [];
  const partIds = new Set<string>();
  input.parts.forEach((part, index) => {
    if (part.id === input.applicationId || partIds.has(part.id))
      refusals.push({
        path: ['parts', index, 'id'],
        message: `managed application part id is not unique: ${part.id}`,
      });
    partIds.add(part.id);
  });
  input.applicationDependencies.forEach((dependency, index) => {
    if (!partIds.has(dependency))
      refusals.push({
        path: ['dependencies', index],
        message: `managed application depends on an undeclared part: ${dependency}`,
      });
  });
  input.parts.forEach((part, index) => {
    part.dependencies.forEach((dependency, dependencyIndex) => {
      if (dependency !== input.applicationId && !partIds.has(dependency))
        refusals.push({
          path: ['parts', index, 'dependencies', dependencyIndex],
          message: `managed application part ${part.id} depends on an undeclared part: ${dependency}`,
        });
    });
  });
  const owned: { owner: string; output: string }[] = input.applicationOutputs.map(
    (output) => ({ owner: input.applicationId, output }),
  );
  input.parts.forEach((part, index) => {
    part.outputs.forEach((output, outputIndex) => {
      const clash = owned.find(
        (one) => nested(one.output, output) || nested(output, one.output),
      );
      if (clash)
        refusals.push({
          path: ['parts', index, 'outputs', outputIndex],
          message: `managed application part ${part.id} output ${output} overlaps ${clash.output} of ${clash.owner}`,
        });
      owned.push({ owner: part.id, output });
    });
  });
  return refusals;
}

/** Each part as the component graph's component and the commands it names. */
export function managedApplicationPartComponents(input: {
  parts: readonly ManagedApplicationPart[];
  applicationPackageRoot: string;
  resourceLimits?: {
    gates?: z.infer<typeof BuildResourceLimitsSchema>;
    builds?: z.infer<typeof BuildResourceLimitsSchema>;
  };
}) {
  const gates: Record<string, ReleaseGateCommand> = {};
  const builds: Record<string, ReleaseBuildCommand> = {};
  const gateLimits = input.resourceLimits?.gates
    ? { buildResourceLimits: input.resourceLimits.gates }
    : {};
  const buildLimits = input.resourceLimits?.builds
    ? { buildResourceLimits: input.resourceLimits.builds }
    : {};
  const components = input.parts.map((part) => {
    const cwd = part.packageRoot ?? input.applicationPackageRoot;
    const partGates: string[] = [];
    const declaredGates: { kind: string; script: string | undefined }[] = [
      { kind: 'check', script: part.scripts.check },
      { kind: 'test', script: part.scripts.test },
    ];
    for (const { kind, script } of declaredGates) {
      if (!script) continue;
      const id = `${part.id}-${kind}`;
      gates[id] = {
        executable: 'bun',
        args: ['run', script],
        cwd,
        phase: 'validate',
        dependsOn: [],
        ...gateLimits,
      };
      partGates.push(id);
    }
    builds[partBuildId(part.id)] = {
      executable: 'bun',
      args: ['run', part.scripts.build],
      cwd,
      dependsOn: part.dependencies.map(partBuildId),
      ...buildLimits,
    };
    return {
      id: part.id,
      inputs: part.inputs,
      dependencies: part.dependencies,
      gates: partGates.sort(),
      builds: [partBuildId(part.id)],
      outputs: [...part.outputs].sort(),
      processes: [],
      probes: [],
    };
  });
  return { components, commands: { gates, builds } };
}

/** The build of a part, or of the application itself, by the component's id. */
export function partBuildId(componentId: string): string {
  return `${componentId}-build`;
}
