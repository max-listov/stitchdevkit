import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  type DependencySection,
  DependencySectionSchema,
} from '../consumer-update/schemas.ts';
import { SemanticVersionSchema } from '../semantic-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../wire-primitives.ts';

/** Backup schema identifier written to `.devkit/dev-sdk-restore-<slug>.json`. */
export const DEV_SDK_CONSUMER_BACKUP_SCHEMA = 'dev-sdk-consumer-backup/v1';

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
  | 'dev-sdk-manifest-invalid'
  | 'dev-sdk-restore-missing';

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

function escapeRegExp(value: string): string {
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
  return path.join(homeDir ?? os.homedir(), '.cache', product, 'dev-sdk');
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

/** Per-manifest pre-dev backup entry recorded by `useDevSdkInConsumer`. */
export const DevSdkConsumerBackupEntrySchema = z.strictObject({
  manifestRelativePath: z.string().min(1),
  section: DependencySectionSchema,
  previousSpec: z.string().min(1).nullable(),
});
export type DevSdkConsumerBackupEntry = z.infer<typeof DevSdkConsumerBackupEntrySchema>;

/** Reversible consumer backup stored at `.devkit/dev-sdk-restore-<slug>.json`. */
export const DevSdkConsumerBackupSchema = z.strictObject({
  schema: z.literal(DEV_SDK_CONSUMER_BACKUP_SCHEMA),
  package: DevSdkPackageNameSchema,
  devVersion: DevSdkVersionSchema,
  sdkContentHash: Sha256HexSchema,
  tarballPath: z.string().startsWith('/'),
  tarballSha256: Sha256HexSchema,
  updatedAt: UtcInstantSchema,
  entries: z.array(DevSdkConsumerBackupEntrySchema).min(1),
});
export type DevSdkConsumerBackup = z.infer<typeof DevSdkConsumerBackupSchema>;

/** Inputs for wiring a local dev-SDK tarball into one or more consumer manifests. */
export interface UseDevSdkInConsumerInput {
  readonly consumerRoot: string;
  readonly manifestFiles?: readonly string[];
  readonly packageName: string;
  readonly tarballPath: string;
  readonly devVersion: string;
  readonly sdkContentHash: string;
  readonly tarballSha256: string;
  readonly section?: DependencySection;
  readonly now?: () => Date;
}

/** Result returned by `useDevSdkInConsumer`. */
export interface UseDevSdkInConsumerResult {
  readonly backupPath: string;
  readonly updatedManifests: readonly string[];
  readonly spec: string;
}

/** Result returned by `restoreDevSdkInConsumer`. */
export interface RestoreDevSdkInConsumerResult {
  readonly backupPath: string;
  readonly restoredManifests: readonly string[];
}

/** Canonical consumer backup path `.devkit/dev-sdk-restore-<slug>.json` for `packageName`. */
export function devSdkConsumerBackupPath(
  consumerRoot: string,
  packageName: string,
): string {
  const slug = normalizeDevSdkPackagePrefix(packageName);
  return path.join(path.resolve(consumerRoot), '.devkit', `dev-sdk-restore-${slug}.json`);
}
