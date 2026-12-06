import { z } from 'zod';
import { ProductVersionStrategySchema } from '../product/product-version.ts';
import { ReleaseSummaryPolicySchema } from './changelog-summary.ts';

export const ReleaseUnitKeySchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const ReleaseRelativeFileSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      value.split('/').every((part) => part !== '' && part !== '..' && part !== '.'),
  );
const UniquePathsSchema = z
  .array(ReleaseRelativeFileSchema)
  .min(1)
  .refine((values) => new Set(values).size === values.length);

const ReleaseUnitBaseSchema = z.strictObject({
  id: ReleaseUnitKeySchema,
  kind: z.enum(['application', 'package', 'suite']),
  manifest: ReleaseRelativeFileSchema,
  tagPrefix: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/),
  changelog: ReleaseRelativeFileSchema,
  shippingPaths: UniquePathsSchema,
  targets: z
    .array(ReleaseUnitKeySchema)
    .min(1)
    .refine((values) => new Set(values).size === values.length),
  members: z
    .array(ReleaseRelativeFileSchema)
    .refine((values) => new Set(values).size === values.length),
  zeroMajorBreaking: z.enum(['minor', 'major']).optional(),
  versionStrategy: ProductVersionStrategySchema.optional(),
  /**
   * Whether the release gate requires a leading plain-text summary paragraph in `changelog`.
   * Absent defaults to `'required'` across the fleet; set `'optional'` to opt out per unit.
   */
  summaryPolicy: ReleaseSummaryPolicySchema.optional(),
});

/**
 * Release unit shape preserved in historical sealed registries, runtime manifests and release
 * journals. Historical entries keep the manifest path they were sealed with (for example a former
 * `release.json`), while new declarations and candidate preparation enforce `ReleaseUnitSchema`.
 */
export const RecordedReleaseUnitSchema = ReleaseUnitBaseSchema.superRefine(
  (unit, context) => {
    if ((unit.kind === 'suite') !== unit.members.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['members'],
        message: 'only a suite declares lockstep member manifests',
      });
    }
    if (unit.versionStrategy && unit.kind !== 'application') {
      context.addIssue({
        code: 'custom',
        path: ['versionStrategy'],
        message: 'calendar versioning is only available to application release units',
      });
    }
    if (!unit.versionStrategy && !unit.zeroMajorBreaking) {
      context.addIssue({
        code: 'custom',
        path: ['zeroMajorBreaking'],
        message: 'semantic versioning requires a zero-major breaking policy',
      });
    }
  },
);

export const ReleaseUnitSchema = RecordedReleaseUnitSchema.superRefine(
  (unit, context) => {
    if (unit.kind === 'application' && unit.manifest !== 'package.json') {
      context.addIssue({
        code: 'custom',
        path: ['manifest'],
        message: 'application release units must declare package.json as manifest',
      });
    }
  },
);
export type ReleaseUnit = z.infer<typeof ReleaseUnitSchema>;
