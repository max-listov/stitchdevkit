import os from 'node:os';
import path from 'node:path';
import { programFolders } from 'stitchkit/program';
import { z } from 'zod';
import { SemanticVersionSchema } from '../semantic-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../wire-primitives.ts';

/** Current schema version for `<sdkDir>/current.json`. */
export const DEV_SDK_MANIFEST_SCHEMA_VERSION = 1;

/** Canonical manifest filename inside a product's private dev-SDK cache directory. */
export const DEV_SDK_MANIFEST_FILENAME = 'current.json';

/** Default number of newest dev-SDK tarballs retained per package on rotation. */
export const DEFAULT_DEV_SDK_KEEP_TARBALLS = 3;

/**
 * SemVer 2.0.0 safe prerelease version format for local dev-SDK builds:
 * `<baseVersion>-dev.s<12-char-lowercase-hex-hash>` (`s` avoids leading-zero numeric identifiers).
 */
export const DEV_SDK_VERSION_PATTERN = /^\d+\.\d+\.\d+-dev\.s[0-9a-f]{12}$/u;

const DEV_SDK_PRODUCT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const DEV_SDK_PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/u;
const GENERIC_DEV_SDK_TARBALL_PATTERN =
  /^[a-z0-9][a-z0-9._-]*-\d+\.\d+\.\d+-dev\.s[0-9a-f]{12}\.tgz$/u;

/** Validated lowercase npm package name (scoped `@scope/name` or unscoped `name`). */
export const DevSdkPackageNameSchema = z
  .string()
  .regex(
    DEV_SDK_PACKAGE_NAME_PATTERN,
    'expected a valid lowercase npm package name (scoped or unscoped)',
  )
  .refine((value) => !value.includes('..'), 'package name must not contain ".."');
export type DevSdkPackageName = z.infer<typeof DevSdkPackageNameSchema>;

/** Validated dev-SDK version string matching `<baseVersion>-dev.s<12hex>`. */
export const DevSdkVersionSchema = z
  .string()
  .regex(DEV_SDK_VERSION_PATTERN, 'expected <major.minor.patch>-dev.s<12hex>');
export type DevSdkVersion = z.infer<typeof DevSdkVersionSchema>;

/** Strict schema for `<sdkDir>/current.json`. */
export const DevSdkManifestSchema = z.strictObject({
  schemaVersion: z.literal(DEV_SDK_MANIFEST_SCHEMA_VERSION),
  package: DevSdkPackageNameSchema,
  baseVersion: SemanticVersionSchema,
  devVersion: DevSdkVersionSchema,
  sdkContentHash: Sha256HexSchema,
  head: z.string().min(1),
  tarball: z.string().startsWith('/'),
  tarballSha256: Sha256HexSchema,
  sourceDir: z.string().startsWith('/'),
  builtAt: UtcInstantSchema,
});
export type DevSdkManifest = z.infer<typeof DevSdkManifestSchema>;

/** Observed integrity and freshness state of a local dev-SDK cache directory. */
export const DevSdkStateSchema = z.enum(['absent', 'current', 'stale', 'broken']);
export type DevSdkState = z.infer<typeof DevSdkStateSchema>;

/** Structured status report returned by `inspectDevSdkStatus`. */
export interface DevSdkStatus {
  readonly present: boolean;
  readonly state: DevSdkState;
  readonly tarballExists: boolean;
  readonly matchesSource: boolean | null;
  readonly currentSourceHash: string | null;
  readonly manifest: DevSdkManifest | null;
  readonly detail: string | null;
}

/** Typed refusal codes thrown by `stitchdevkit/dev-sdk` operations. */
export type DevSdkRefusalCode =
  | 'dev-sdk-invalid-argument'
  | 'dev-sdk-unsafe-path'
  | 'dev-sdk-source-missing'
  | 'dev-sdk-source-unreadable'
  | 'dev-sdk-pack-failed'
  | 'dev-sdk-integrity-mismatch'
  | 'dev-sdk-manifest-invalid';

/** Structured failure thrown when a dev-SDK operation refuses fail-closed. */
export class DevSdkRefusal extends Error {
  constructor(
    readonly code: DevSdkRefusalCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'DevSdkRefusal';
  }
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Default private cache directory for a product's local dev-SDK tarballs:
 * `<homeDir>/.cache/<product>/dev-sdk`.
 */
export function defaultDevSdkDir(product: string, homeDir?: string): string {
  if (!DEV_SDK_PRODUCT_SLUG_PATTERN.test(product) || product.includes('..')) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `product slug "${product}" must match /^[a-z0-9][a-z0-9._-]{0,63}$/ without ".."`,
    );
  }
  if (homeDir !== undefined && (!path.isAbsolute(homeDir) || homeDir.includes('\0'))) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `homeDir "${homeDir}" must be an absolute path without NUL bytes`,
    );
  }
  return path.join(
    programFolders({ name: product, kind: 'user', root: homeDir ?? os.homedir() }).cache,
    'dev-sdk',
  );
}

/** Format a deterministic SemVer 2.0.0 prerelease dev-SDK version from base version + SHA-256 hash. */
export function formatDevSdkVersion(baseVersion: string, sdkContentHash: string): string {
  if (!SemanticVersionSchema.safeParse(baseVersion).success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `baseVersion "${baseVersion}" must be a plain semantic version (X.Y.Z)`,
    );
  }
  if (!Sha256HexSchema.safeParse(sdkContentHash).success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      'sdkContentHash must be a 64-character lowercase SHA-256 hex digest',
    );
  }
  return `${baseVersion}-dev.s${sdkContentHash.slice(0, 12)}`;
}

/** Normalize an npm package name into a filename-safe prefix (`@scope/name` -> `scope-name`). */
export function normalizeDevSdkPackagePrefix(packageName: string): string {
  const checked = DevSdkPackageNameSchema.safeParse(packageName);
  if (!checked.success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `invalid npm package name "${packageName}"`,
    );
  }
  return checked.data.startsWith('@')
    ? checked.data.slice(1).replace('/', '-')
    : checked.data;
}

/** Build the canonical dev-SDK tarball filename (`<normalized-package>-<devVersion>.tgz`). */
export function devSdkTarballFilename(packageName: string, devVersion: string): string {
  const prefix = normalizeDevSdkPackagePrefix(packageName);
  if (!DevSdkVersionSchema.safeParse(devVersion).success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `devVersion "${devVersion}" must match <major.minor.patch>-dev.s<12hex>`,
    );
  }
  return `${prefix}-${devVersion}.tgz`;
}

/** Return true when `filename` is a canonical dev-SDK tarball filename (optionally scoped to `packageName`). */
export function isDevSdkTarballFilename(filename: string, packageName?: string): boolean {
  if (
    filename.length === 0 ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('\0')
  ) {
    return false;
  }
  if (packageName === undefined) {
    return GENERIC_DEV_SDK_TARBALL_PATTERN.test(filename);
  }
  const prefix = normalizeDevSdkPackagePrefix(packageName);
  const scopedPattern = new RegExp(
    `^${escapeRegExp(prefix)}-\\d+\\.\\d+\\.\\d+-dev\\.s[0-9a-f]{12}\\.tgz$`,
    'u',
  );
  return scopedPattern.test(filename);
}
