import { z } from 'zod';
import { KebabIdentifierSchema } from '../contract/primitives.ts';
import { RuntimeCheckReferencesSchema } from '../contract/runtime-check-reference.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
  ProductionRuntimeTargetSchema,
  RuntimeOperatorDeclarationSchema,
  RuntimeResourceBudgetSchema,
} from '../contract/runtime-manifest.ts';

/** Exact `0.309.x` `kind: "pm2"` target shape retired in `0.310.0`. */
export const LegacyPm2RuntimeTargetSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  kind: z.literal('pm2'),
  processName: z.string().min(1),
  lifecycle: z.enum(['continuous', 'scheduled', 'one-shot']),
  criticality: z.enum(['critical', 'non-critical']),
  probes: z.array(z.string().min(1)).default([]),
  checks: RuntimeCheckReferencesSchema.optional(),
  resourceBudget: RuntimeResourceBudgetSchema,
  operator: RuntimeOperatorDeclarationSchema.optional(),
});
type LegacyPm2RuntimeTarget = z.infer<typeof LegacyPm2RuntimeTargetSchema>;

/** Exact `0.309.x` `managedApplicationRuntime.declaration.runtime` binding shape for PM2. */
const LegacyPm2ManagedRuntimeBindingSchema = z.strictObject({
  mode: z.literal('pm2'),
  targetId: KebabIdentifierSchema,
  processName: z.string().min(1),
});

interface ParsedLegacy0309ManifestHolders {
  targets: ProductionRuntimeManifest['targets'];
  legacyPm2Targets: LegacyPm2RuntimeTarget[];
}

/**
 * Strictly validates a retained `<= 0.309.x` `.release/runtime-manifest.json` that failed
 * `ProductionRuntimeManifestSchema` solely because of retired `kind: "pm2"` targets and/or a
 * `managedApplicationRuntime.declaration.runtime.mode === "pm2"` binding.
 *
 * Returns `null` on any non-legacy or corrupt manifest (malformed PM2 target, unknown target kind,
 * broken routes, invalid fields, or extra keys) so holder inspection stays fail-closed.
 */
export function parseLegacy0309RuntimeManifestForHolders(
  raw: unknown,
): ParsedLegacy0309ManifestHolders | null {
  const rootRecord = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!rootRecord.success) return null;
  const source = rootRecord.data;
  if (source.schema !== 'runtime-manifest/v1' || !Array.isArray(source.targets)) {
    return null;
  }

  let legacyFeatures = 0;
  const validationTargets: unknown[] = [];
  const survivingTargets: ProductionRuntimeManifest['targets'] = [];
  const legacyPm2Targets: LegacyPm2RuntimeTarget[] = [];

  for (const target of source.targets) {
    const current = ProductionRuntimeTargetSchema.safeParse(target);
    if (current.success) {
      validationTargets.push(target);
      survivingTargets.push(current.data);
      continue;
    }
    const legacy = LegacyPm2RuntimeTargetSchema.safeParse(target);
    if (!legacy.success) return null;
    legacyFeatures += 1;
    legacyPm2Targets.push(legacy.data);
    /* Stand-in systemd target keeps the exact id so route-target binding checks still run. */
    validationTargets.push({
      id: legacy.data.id,
      kind: 'systemd',
      unit: `${legacy.data.id}.service`,
      lifecycle: legacy.data.lifecycle,
      criticality: legacy.data.criticality,
      probes: legacy.data.probes,
      ...(legacy.data.checks ? { checks: legacy.data.checks } : {}),
      resourceBudget: legacy.data.resourceBudget,
      ...(legacy.data.operator ? { operator: legacy.data.operator } : {}),
    });
  }

  let validationPassport = source.managedApplicationRuntime;
  if (
    Object.hasOwn(source, 'managedApplicationRuntime') &&
    source.managedApplicationRuntime !== undefined
  ) {
    const passport = z
      .record(z.string(), z.unknown())
      .safeParse(source.managedApplicationRuntime);
    if (!passport.success) return null;
    const declaration = z
      .record(z.string(), z.unknown())
      .safeParse(passport.data.declaration);
    if (!declaration.success) return null;
    const legacyBinding = LegacyPm2ManagedRuntimeBindingSchema.safeParse(
      declaration.data.runtime,
    );
    if (legacyBinding.success) {
      legacyFeatures += 1;
      validationPassport = {
        ...passport.data,
        declaration: {
          ...declaration.data,
          runtime: {
            mode: 'systemd',
            targetId: legacyBinding.data.targetId,
          },
        },
      };
    }
  }

  if (legacyFeatures === 0) return null;

  const validated = ProductionRuntimeManifestSchema.safeParse({
    ...source,
    targets: validationTargets,
    ...(Object.hasOwn(source, 'managedApplicationRuntime')
      ? { managedApplicationRuntime: validationPassport }
      : {}),
  });
  if (!validated.success) return null;

  return { targets: survivingTargets, legacyPm2Targets };
}
