import { z } from 'zod';
import { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import type { ReleaseGateCommand } from '../contract/commands.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { KebabIdentifierSchema, PackageScriptSchema } from '../contract/primitives.ts';
import { GateReadsSchema } from '../plan/component-plan.ts';

export const ManagedApplicationResourceLimitsSchema = z.strictObject({
  gates: BuildResourceLimitsSchema.optional(),
  builds: BuildResourceLimitsSchema.optional(),
});
export type ManagedApplicationResourceLimits = z.infer<
  typeof ManagedApplicationResourceLimitsSchema
>;

/** Ordering and admission of an existing gate. Its package, script and component stay bound. */
const GateSettingsSchema = z.strictObject({
  phase: z.enum(['prepare', 'validate']).default('validate'),
  dependsOn: z.array(KebabIdentifierSchema).default([]),
  reads: z.array(GateReadsSchema).optional(),
  resourceLimits: BuildResourceLimitsSchema.optional(),
});
export const ManagedGateOverridesSchema = z.record(
  KebabIdentifierSchema,
  GateSettingsSchema,
);
export type ManagedGateOverrides = z.infer<typeof ManagedGateOverridesSchema>;

export const ManagedApplicationUniversalGateSchema = GateSettingsSchema.extend({
  id: KebabIdentifierSchema,
  script: PackageScriptSchema,
  packageRoot: RelativePathSchema.optional(),
  deferrable: z.boolean().optional(),
  execution: z.enum(['source', 'target']).optional(),
  retiredHandoff: z.enum(['inherit', 'omit']).optional(),
}).superRefine((gate, context) => {
  if (gate.execution === 'source' && gate.reads?.includes('database')) {
    context.addIssue({
      code: 'custom',
      path: ['execution'],
      message: 'a source universal gate cannot read the target database',
    });
  }
});
export type ManagedApplicationUniversalGate = z.infer<
  typeof ManagedApplicationUniversalGateSchema
>;

/** Apply graph edges without moving a selective gate into the universal set. */
export function applyManagedGateOverrides(
  gates: Record<string, ReleaseGateCommand>,
  overrides: ManagedGateOverrides,
  universalGates: readonly string[],
): void {
  for (const [id, settings] of Object.entries(overrides)) {
    const command = gates[id];
    if (!command || universalGates.includes(id))
      throw new Error(
        `gateOverrides.${id} does not name a derived application, role or part gate`,
      );
    const { phase, dependsOn, reads, resourceLimits } = settings;
    gates[id] = {
      ...command,
      phase,
      dependsOn: [...dependsOn],
      ...(reads !== undefined ? { reads: [...reads] } : {}),
      ...(reads?.includes('database') ? { execution: 'target' } : {}),
      ...(resourceLimits !== undefined ? { buildResourceLimits: resourceLimits } : {}),
    };
  }
}

type GateRefusal = { path: (string | number)[]; message: string };

/** Validate declared universal gates for duplicates and collisions with derived gate ids. */
export function managedApplicationUniversalGateRefusals(input: {
  gates: readonly ManagedApplicationUniversalGate[];
  reservedGateIds: ReadonlySet<string>;
}): GateRefusal[] {
  const refusals: GateRefusal[] = [];
  const seen = new Set<string>();
  input.gates.forEach((gate, index) => {
    if (seen.has(gate.id)) {
      refusals.push({
        path: ['universalGates', index, 'id'],
        message: `universal gate ${gate.id} is declared more than once`,
      });
    }
    seen.add(gate.id);
    if (input.reservedGateIds.has(gate.id)) {
      refusals.push({
        path: ['universalGates', index, 'id'],
        message: `universal gate ${gate.id} collides with a derived managed application gate`,
      });
    }
  });
  return refusals;
}

/** Convert declared universal gates into component-command definitions and sorted ids. */
export function buildManagedApplicationUniversalGates(input: {
  gates: readonly ManagedApplicationUniversalGate[];
  applicationPackageRoot: string;
  applicationGateExecution?: 'source' | 'target' | undefined;
  applicationGateLimits?: z.infer<typeof BuildResourceLimitsSchema> | undefined;
}): { gateIds: string[]; commands: Record<string, ReleaseGateCommand> } {
  const commands: Record<string, ReleaseGateCommand> = {};
  const gateIds: string[] = [];
  for (const gate of input.gates) {
    const execution =
      gate.execution ??
      (gate.reads?.includes('database') ? undefined : input.applicationGateExecution);
    const buildResourceLimits = gate.resourceLimits ?? input.applicationGateLimits;
    commands[gate.id] = {
      executable: 'bun',
      args: ['run', gate.script],
      cwd: gate.packageRoot ?? input.applicationPackageRoot,
      phase: gate.phase,
      dependsOn: [...gate.dependsOn],
      ...(gate.deferrable !== undefined ? { deferrable: gate.deferrable } : {}),
      ...(execution !== undefined ? { execution } : {}),
      ...(gate.reads !== undefined ? { reads: [...gate.reads] } : {}),
      ...(gate.retiredHandoff !== undefined
        ? { retiredHandoff: gate.retiredHandoff }
        : {}),
      ...(buildResourceLimits !== undefined ? { buildResourceLimits } : {}),
    };
    gateIds.push(gate.id);
  }
  return { gateIds: gateIds.sort(), commands };
}
