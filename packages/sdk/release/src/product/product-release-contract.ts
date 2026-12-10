import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseIdentitySchema } from '../release/identity.ts';
import {
  RecordedReleaseUnitSchema,
  ReleaseRelativeFileSchema,
  ReleaseUnitKeySchema,
  ReleaseUnitSchema,
} from '../release/unit-contract.ts';
import {
  compareProductVersions,
  ProductVersionSchema,
  parseProductVersion,
  productVersionStrategyKey,
} from './product-version.ts';

export const ProductReleaseImpactSchema = z
  .object({
    kind: z.enum(['patch', 'minor', 'breaking']),
    audience: z.array(z.string().trim().min(1)),
    migration: z.string().trim(),
  })
  .superRefine((value, context) => {
    if (
      value.kind === 'breaking' &&
      (value.audience.length === 0 || value.migration.length < 10)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'breaking release requires an audience and actionable migration notes',
      });
    }
  });

export const ProductReleaseSchema = z
  .object({
    schema: z.literal('product-release/v1'),
    unit: RecordedReleaseUnitSchema,
    version: ProductVersionSchema,
    tag: z.string().min(1),
    identity: ReleaseIdentitySchema,
    shippingDigest: Sha256HexSchema,
    notes: z.string().trim().min(10),
    impact: ProductReleaseImpactSchema,
  })
  .superRefine((value, context) => {
    if (
      value.identity.digest !==
      canonicalDigestPure({
        sha: value.identity.sha,
        inputDigest: value.identity.inputDigest,
      })
    ) {
      context.addIssue({
        code: 'custom',
        path: ['identity'],
        message: 'release identity digest mismatch',
      });
    }
    if (value.tag !== `${value.unit.tagPrefix}${value.version}`) {
      context.addIssue({
        code: 'custom',
        path: ['tag'],
        message: 'product tag and manifest version differ',
      });
    }
    try {
      parseProductVersion(value.version, value.unit.versionStrategy);
    } catch (error) {
      context.addIssue({
        code: 'custom',
        path: ['version'],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
export type ProductRelease = z.infer<typeof ProductReleaseSchema>;

const ProductOutputIdentitySchema = z.object({
  sha: GitShaSchema,
  digest: Sha256HexSchema,
});

const ProductArtifactSchema = z.object({
  target: ReleaseUnitKeySchema,
  platform: z.object({
    os: z.string().min(1),
    arch: z.string().min(1),
    runtime: z.string().min(1),
  }),
  outputs: z
    .record(
      ReleaseRelativeFileSchema,
      z.union([
        ProductOutputIdentitySchema,
        z.object({
          processes: z
            .record(ReleaseUnitKeySchema, ProductOutputIdentitySchema)
            .refine((processes) => Object.keys(processes).length > 0),
        }),
      ]),
    )
    .refine((outputs) => Object.keys(outputs).length > 0),
});
export type ProductArtifact = z.infer<typeof ProductArtifactSchema>;

export function productOutputForProcess(
  outputs: ProductArtifact['outputs'],
  output: string,
  process: string,
) {
  const entry = outputs[output];
  return entry && ('processes' in entry ? entry.processes[process] : entry);
}

export const ProductPublicationSchema = z
  .object({
    release: ProductReleaseSchema,
    artifacts: z.array(ProductArtifactSchema).min(1),
    publishedAt: UtcInstantSchema,
  })
  .superRefine((value, context) => {
    const targets = value.artifacts.map((artifact) => artifact.target);
    if (
      new Set(targets).size !== targets.length ||
      targets.some((target) => !value.release.unit.targets.includes(target))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'artifacts must name distinct declared targets',
      });
    }
  });
export type ProductPublication = z.infer<typeof ProductPublicationSchema>;

export function productPublicationTargetDigest(
  publication: ProductPublication,
  target: string,
): string | null {
  const artifact = publication.artifacts.find((entry) => entry.target === target);
  return artifact
    ? canonicalDigestPure({ release: publication.release, artifact })
    : null;
}

/**
 * A product release as the repository declares it: the unit and the target. Where the node keeps
 * the registry of what it published is the node's fact, filled in when the project is bound.
 */
export const RepositoryProductReleaseDeclarationSchema = z
  .strictObject({
    unit: ReleaseUnitSchema,
    target: ReleaseUnitKeySchema,
  })
  .refine((value) => value.unit.targets.includes(value.target), {
    error: 'deployment artifact target must be declared',
  });

export const ProductReleaseDeclarationSchema = z
  .strictObject({
    unit: ReleaseUnitSchema,
    registryFile: AbsolutePathSchema,
    target: ReleaseUnitKeySchema,
  })
  .refine((value) => value.unit.targets.includes(value.target), {
    error: 'deployment artifact target must be declared',
  });

export function assertProductImpact(previous: string, release: ProductRelease): void {
  if (
    compareProductVersions(release.version, previous, release.unit.versionStrategy) <= 0
  )
    throw new Error('product-version-must-increase');
  if (release.unit.versionStrategy) return;
  const [oldMajor, oldMinor] = previous.split(/[.+-]/).slice(0, 3).map(BigInt);
  const [major, minor] = release.version.split(/[.+-]/).slice(0, 3).map(BigInt);
  const majorChanged = major !== oldMajor;
  const minorChanged = minor !== oldMinor;
  if (release.impact.kind === 'minor' && !majorChanged && !minorChanged)
    throw new Error('minor-impact-requires-minor-bump');
  if (
    release.impact.kind === 'breaking' &&
    !majorChanged &&
    !(major === 0n && release.unit.zeroMajorBreaking === 'minor' && minorChanged)
  ) {
    throw new Error('breaking-impact-requires-major-bump-or-declared-zero-minor-policy');
  }
}

export type RepositoryProductReleaseDeclaration = z.infer<
  typeof RepositoryProductReleaseDeclarationSchema
>;
export type ProductReleaseDeclaration = z.infer<typeof ProductReleaseDeclarationSchema>;

type ComparableInstallUnit = Omit<
  ProductReleaseDeclaration['unit'],
  'versionStrategy' | 'summaryPolicy'
> & {
  versionStrategy: string;
};

const COMPARABLE_UNIT_FIELDS: readonly (keyof ComparableInstallUnit)[] = [
  'id',
  'kind',
  'manifest',
  'tagPrefix',
  'changelog',
  'shippingPaths',
  'targets',
  'members',
  'zeroMajorBreaking',
  'versionStrategy',
];

/**
 * Unit equality for installing historical publications: compares the version scheme
 * (`productVersionStrategyKey`) rather than `versionStrategy.timeZone`, so switching a calendar
 * unit from a regional city to `UTC` keeps previously published releases installable by version
 * while any change to unit identity, targets, manifest, shipping paths or version scheme still
 * refuses fail-closed.
 */
function comparableInstallUnit(
  unit: ProductReleaseDeclaration['unit'],
): ComparableInstallUnit {
  return {
    id: unit.id,
    kind: unit.kind,
    manifest: unit.manifest,
    tagPrefix: unit.tagPrefix,
    changelog: unit.changelog,
    shippingPaths: unit.shippingPaths,
    targets: unit.targets,
    members: unit.members,
    ...(unit.zeroMajorBreaking === undefined
      ? {}
      : { zeroMajorBreaking: unit.zeroMajorBreaking }),
    versionStrategy: productVersionStrategyKey(unit.versionStrategy),
  };
}

/** Verifies a published unit matches the current declaration except for `versionStrategy.timeZone`. */
export function assertInstallPublicationUnitCompatible(
  published: ProductReleaseDeclaration['unit'],
  declared: ProductReleaseDeclaration['unit'],
): void {
  const publishedUnit = comparableInstallUnit(published);
  const declaredUnit = comparableInstallUnit(declared);
  if (canonicalJson(publishedUnit) !== canonicalJson(declaredUnit)) {
    const mismatchedFields = COMPARABLE_UNIT_FIELDS.filter(
      (field) =>
        canonicalJson(publishedUnit[field] ?? null) !==
        canonicalJson(declaredUnit[field] ?? null),
    );
    throw new Error(
      `deployment-install-publication-unit-mismatch: ${mismatchedFields.join(', ')}`,
    );
  }
}
