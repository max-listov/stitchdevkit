import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseRelativeFileSchema } from '../release/unit-contract.ts';

const PREVIOUS_BUILD_ASSETS_MANIFEST_SUFFIX = '.previous-build.json';

/**
 * Relative POSIX path inside a `previousBuildAssets` directory.
 *
 * Matches any regular file name emitted by `readdir` (including leading/trailing whitespace,
 * backslashes, or drive-like prefixes) while forbidding absolute paths, NUL bytes, and empty,
 * `.`, or `..` segments so recorded `0.317.0`–`0.318.1` manifests stay readable.
 */
const InheritedRelativePosixPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\0') &&
      !value.split('/').some((part) => part === '' || part === '.' || part === '..'),
    'an inherited asset path is relative and names no parent',
  );

/** The manifest recorded beside a directory that kept files from the previous build. */
export const PreviousBuildAssetsManifestSchema = z.strictObject({
  schema: z.literal('previous-build-assets/v1'),
  /** The release whose own build held these files. */
  from: GitShaSchema,
  files: z
    .array(
      z.strictObject({
        path: InheritedRelativePosixPathSchema,
        sha256: Sha256HexSchema,
        bytes: z.number().int().nonnegative(),
      }),
    )
    .min(1),
});

export type PreviousBuildAssetsManifest = z.infer<
  typeof PreviousBuildAssetsManifestSchema
>;

/** Paired digests of one output tree before and after copying previous-build assets into it. */
export const OutputPreviousBuildAssetDigestSchema = z.strictObject({
  builtDigest: Sha256HexSchema,
  servedDigest: Sha256HexSchema,
});

export type OutputPreviousBuildAssetDigest = z.infer<
  typeof OutputPreviousBuildAssetDigestSchema
>;

/** Recorded built/served output digest pairs for outputs that carry previous-build assets. */
export const PreviousBuildAssetDigestMapSchema = z.record(
  ReleaseRelativeFileSchema,
  OutputPreviousBuildAssetDigestSchema,
);

export type PreviousBuildAssetDigestMap = z.infer<
  typeof PreviousBuildAssetDigestMapSchema
>;

/** The manifest of a declared directory sits beside it, inside the same output, and is never served. */
export function previousBuildAssetsManifestPath(assetsDirectory: string): string {
  return `${assetsDirectory}${PREVIOUS_BUILD_ASSETS_MANIFEST_SUFFIX}`;
}
