import { z } from 'zod';
import { TargetBindingStrategySchema } from '../../../src/release-availability.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { BuildDataFingerprintIdSchema } from '../build/build-data.ts';
import { KebabIdentifierSchema } from '../contract/primitives.ts';
import { ComponentSelectionSchema } from './component-selection.ts';
import { EnvironmentFileRebuildSchema } from './environment-file-rebuild.ts';
import { ServingCompositionSchema } from './serving-composition.ts';

const OutputPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !value.startsWith('/') && !value.split('/').includes('..'),
    'component output must stay inside the release root',
  );

const CanonicalStringArraySchema = z.array(z.string()).superRefine((values, context) => {
  const canonical = [...new Set(values)].sort();
  if (
    canonical.length !== values.length ||
    canonical.some((value, index) => value !== values[index])
  ) {
    context.addIssue({
      code: 'custom',
      message: 'component plan arrays must be unique and canonically sorted',
    });
  }
});

const CanonicalOutputArraySchema = z
  .array(OutputPathSchema)
  .superRefine((values, context) => {
    const canonical = [...new Set(values)].sort();
    if (
      canonical.length !== values.length ||
      canonical.some((value, index) => value !== values[index])
    ) {
      context.addIssue({
        code: 'custom',
        message: 'component outputs must be unique and canonically sorted',
      });
    }
  });

const OrderedIdentifierArraySchema = z
  .array(KebabIdentifierSchema)
  .superRefine((values, context) => {
    if (new Set(values).size !== values.length) {
      context.addIssue({
        code: 'custom',
        message: 'ordered component plan arrays must be unique',
      });
    }
  });

export const ComponentReleasePlanSchema = z
  .object({
    schemaVersion: z.literal(5),
    selection: ComponentSelectionSchema.optional(),
    servingComposition: ServingCompositionSchema.optional(),
    kind: z.enum(['no-op', 'selective', 'full']),
    reason: z.string().min(1),
    changedPaths: CanonicalStringArraySchema,
    adoptionPaths: CanonicalStringArraySchema,
    controlPlanePaths: CanonicalStringArraySchema,
    /**
     * What the release wrote about itself — the pinned version, the dated changelog — kept apart
     * from `controlPlanePaths`, which names the release machinery a change can break. Absent when
     * there is none, and in a plan sealed before the field existed, which still reads with the
     * digest it was sealed under.
     */
    releaseMetadataPaths: CanonicalStringArraySchema.optional(),
    components: CanonicalStringArraySchema,
    gates: OrderedIdentifierArraySchema,
    deferrableGates: CanonicalStringArraySchema.default([]),
    builds: CanonicalStringArraySchema,
    outputs: CanonicalOutputArraySchema,
    reusedOutputs: CanonicalOutputArraySchema,
    processes: CanonicalStringArraySchema,
    disabledProcesses: CanonicalStringArraySchema.optional(),
    processOutputs: z.record(KebabIdentifierSchema, CanonicalOutputArraySchema),
    probes: CanonicalStringArraySchema,
    databaseImpact: z.boolean(),
    targetBindingStrategy: TargetBindingStrategySchema.default('disruptive'),
    buildInputProviderIds: CanonicalStringArraySchema.optional(),
    buildInputFingerprints: z
      .record(
        z.union([KebabIdentifierSchema, BuildDataFingerprintIdSchema]),
        Sha256HexSchema,
      )
      .optional(),
    contentActions: CanonicalStringArraySchema.optional(),
    contentOverwriteScopes: CanonicalStringArraySchema.optional(),
    /**
     * The components the plan would have reused whose outputs were built with another environment
     * file than the node holds, in id order: rebuilt, or kept by an explicit selection. Absent when
     * there are none, and in a plan sealed before the field existed.
     */
    environmentFileRebuilds: z.array(EnvironmentFileRebuildSchema).min(1).optional(),
  })
  .superRefine((plan, context) => {
    if (!plan.selection) return;
    const same = (left: string[], right: string[]) =>
      left.length === right.length &&
      left.every((value, index) => value === right[index]);
    const mutations = plan.selection.liveMutations;
    for (const { field, agrees } of [
      { field: 'components', agrees: same(plan.components, plan.selection.published) },
      { field: 'processes', agrees: same(plan.processes, mutations.processes) },
      { field: 'databaseImpact', agrees: plan.databaseImpact === mutations.database },
      {
        field: 'contentActions',
        agrees: same(plan.contentActions ?? [], mutations.content),
      },
      {
        field: 'selection',
        agrees:
          plan.selection.mode !== 'explicit' ||
          same(plan.selection.requested, plan.components),
      },
    ]) {
      if (!agrees)
        context.addIssue({
          code: 'custom',
          path: [String(field)],
          message: 'component selection and live mutation plan disagree',
        });
    }
    if (mutations.channels.length > 0)
      context.addIssue({
        code: 'custom',
        path: ['selection', 'liveMutations', 'channels'],
        message: 'native channel publication is not declared by this release engine',
      });
  });
export type ComponentReleasePlan = z.infer<typeof ComponentReleasePlanSchema>;
