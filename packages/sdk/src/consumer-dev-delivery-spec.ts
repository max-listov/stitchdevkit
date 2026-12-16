import path from 'node:path';
import { z } from 'zod';
import type {
  DependencySection,
  PackageSectionsSchema,
} from './consumer-update/schemas.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { SemanticVersionSchema } from './semantic-version.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

/** Backup schema identifier written by consumer dev-delivery and verified by SDK readers. */
export const CONSUMER_DEV_BACKUP_SCHEMA = 'consumer-dev-delivery-backup/v1';

/** Relative path of the reversible consumer dev-delivery backup under a consumer checkout. */
export const CONSUMER_DEV_BACKUP_REL = '.devkit/dev-delivery-restore.json';

/** Where a consumer holds the trials of other packages of the family (`devkit preview try`). */
export const PACKAGE_TRIAL_DIR_REL = '.devkit/trials';

/** Relative directory holding local working-tree dev tarballs inside a consumer checkout. */
export const CONSUMER_DEV_TARBALL_DIR_REL = '.devkit/dev-tarballs';

export const CONSUMER_DEV_SHORT_HASH_LENGTH = 12;

/** Receipt schema of a DevKit preview a consumer releases with before DevKit publishes it. */
export const CONSUMER_PREVIEW_RECEIPT_SCHEMA = 'consumer-devkit-preview/v1';

/** Relative path of the committed DevKit preview receipt under a consumer checkout. */
export const CONSUMER_PREVIEW_RECEIPT_REL = '.devkit/devkit-preview.json';

/** Relative directory holding the committed DevKit preview archive; it ships with the release tree. */
export const CONSUMER_PREVIEW_TARBALL_DIR_REL = 'vendor/stitchdevkit';

/**
 * How a working-tree DevKit reaches a consumer. `dev` is the temporary local delivery, which every
 * release path refuses; `preview` is a committed archive of a version DevKit has not published yet,
 * which the consumer releases with until it switches back to npm (`devkit consumer-update`).
 */
type ConsumerDevDeliveryKind = 'dev' | 'preview';

const TARBALL_LOCATIONS: Record<
  ConsumerDevDeliveryKind,
  { readonly directory: string; readonly infix: string }
> = {
  dev: { directory: CONSUMER_DEV_TARBALL_DIR_REL, infix: 'dev' },
  preview: { directory: CONSUMER_PREVIEW_TARBALL_DIR_REL, infix: 'preview' },
};

function tarballFilenamePattern(kind: ConsumerDevDeliveryKind): RegExp {
  return new RegExp(
    `^${DEVKIT_PACKAGE_NAME}-${TARBALL_LOCATIONS[kind].infix}-([0-9a-f]{${CONSUMER_DEV_SHORT_HASH_LENGTH}})\\.tgz$`,
    'u',
  );
}

const DEV_TARBALL_ANYWHERE_RE = new RegExp(
  `(?:^|/)${DEVKIT_PACKAGE_NAME}-dev-[0-9a-f]{${CONSUMER_DEV_SHORT_HASH_LENGTH}}\\.tgz$`,
  'u',
);
const DEV_SDK_CACHE_SEGMENT_RE = /(?:^|\/)dev-sdk(?:\/|$)/u;
const DEV_SDK_PRERELEASE_TARBALL_RE = /-dev\.s[0-9a-f]{12}\.tgz$/u;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/u;

type ManifestDependencySection = DependencySection | 'overrides';

interface ManifestDependencyEntry {
  readonly section: ManifestDependencySection;
  readonly name: string;
  readonly spec: string;
}

/** Reversible consumer dev-delivery backup stored at `.devkit/dev-delivery-restore.json`. */
export const ConsumerDevBackupSchema = z.strictObject({
  schema: z.literal(CONSUMER_DEV_BACKUP_SCHEMA),
  buildHash: z.string().regex(/^[0-9a-f]{12,128}$/u),
  version: SemanticVersionSchema,
  tarballPath: z.string().startsWith('/'),
  packageJson: z.string(),
  bunLock: z.string().nullable(),
  extraPackageJsons: z.record(z.string().min(1), z.string()).optional(),
  extraBunLocks: z.record(z.string().min(1), z.string().nullable()).optional(),
  installedAt: z.string().min(1),
});
export type ConsumerDevBackup = z.infer<typeof ConsumerDevBackupSchema>;

/** Committed DevKit preview receipt stored at `.devkit/devkit-preview.json`. */
export const ConsumerPreviewReceiptSchema = z.strictObject({
  schema: z.literal(CONSUMER_PREVIEW_RECEIPT_SCHEMA),
  /** The version the DevKit tree declared when it was packed. */
  version: SemanticVersionSchema,
  /** SHA-256 of the archive bytes, the identity of the preview. */
  buildHash: Sha256HexSchema,
  /** The npm version the consumer pinned before the preview, which the switch back never goes below. */
  npmVersion: SemanticVersionSchema,
  /** The DevKit commit the tree stood on, and whether it carried changes beyond it. */
  source: z.strictObject({
    commit: GitShaSchema,
    dirty: z.boolean(),
  }),
  installedAt: z.string().min(1),
});
export type ConsumerPreviewReceipt = z.infer<typeof ConsumerPreviewReceiptSchema>;

export interface ActiveConsumerDevDelivery {
  readonly kind: ConsumerDevDeliveryKind;
  readonly schema:
    | typeof CONSUMER_DEV_BACKUP_SCHEMA
    | typeof CONSUMER_PREVIEW_RECEIPT_SCHEMA;
  readonly boundaryRoot: string;
  readonly buildHash: string;
  readonly shortHash: string;
  readonly version: string;
  readonly backedUpVersion: string;
  readonly tarballRelativePath: string;
  readonly tarballAbsolutePath: string;
  readonly installedAt: string;
}

export type ConsumerDevDeliveryInspection =
  | { readonly status: 'inactive' }
  | { readonly status: 'active'; readonly devDelivery: ActiveConsumerDevDelivery }
  | { readonly status: 'invalid'; readonly reason: string };

export type ConsumerDevDeliveryContext =
  | { readonly status: 'inactive' }
  | {
      readonly status: 'active';
      readonly rootDevDelivery: ActiveConsumerDevDelivery;
      readonly boundaryDevDeliveries: ReadonlyMap<string, ActiveConsumerDevDelivery>;
    }
  | { readonly status: 'invalid'; readonly reason: string };

type MatchedConsumerDevDeliverySpec =
  | {
      readonly kind: 'dev-tarball';
      readonly tarballAbsolutePath: string;
      readonly expectedLockResolvedId: string;
    }
  | { readonly kind: 'matching-npm-semver'; readonly version: string };

export function extractDevkitManifestSpecs(
  sections: z.infer<typeof PackageSectionsSchema>,
): Array<{ section: DependencySection; spec: string }> {
  const entries: Array<[DependencySection, Record<string, string> | undefined]> = [
    ['dependencies', sections.dependencies],
    ['devDependencies', sections.devDependencies],
    ['optionalDependencies', sections.optionalDependencies],
    ['peerDependencies', sections.peerDependencies],
  ];
  const matched: Array<{ section: DependencySection; spec: string }> = [];
  for (const [section, record] of entries) {
    const spec = record?.[DEVKIT_PACKAGE_NAME];
    if (spec !== undefined) matched.push({ section, spec });
  }
  return matched;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectOverrideSpecs(
  record: Record<string, unknown>,
  prefix: string,
  out: ManifestDependencyEntry[],
): void {
  for (const [key, value] of Object.entries(record)) {
    const name = prefix.length > 0 ? `${prefix} > ${key}` : key;
    if (typeof value === 'string') {
      out.push({ section: 'overrides', name, spec: value });
    } else if (isPlainRecord(value)) {
      collectOverrideSpecs(value, name, out);
    }
  }
}

/**
 * Extract every declared dependency spec across `dependencies`, `devDependencies`,
 * `optionalDependencies`, `peerDependencies`, and `overrides` (including nested override maps).
 */
export function extractAllManifestDependencySpecs(
  rawManifest: unknown,
): ManifestDependencyEntry[] {
  if (!isPlainRecord(rawManifest)) return [];
  const entries: ManifestDependencyEntry[] = [];
  const flatSections: readonly DependencySection[] = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ];
  for (const section of flatSections) {
    const block = rawManifest[section];
    if (!isPlainRecord(block)) continue;
    for (const [name, value] of Object.entries(block)) {
      if (typeof value === 'string') {
        entries.push({ section, name, spec: value });
      }
    }
  }
  const overrides = rawManifest.overrides;
  if (isPlainRecord(overrides)) {
    collectOverrideSpecs(overrides, '', entries);
  }
  return entries;
}

/**
 * Classify whether a `package.json` dependency spec points at a forbidden local dev-SDK
 * artifact (absolute or home-relative `file:` path, `dev-sdk` cache path, or `-dev.s<12hex>.tgz`
 * / `.devkit/dev-tarballs/` prerelease tarball).
 *
 * Relative vendored release archives (e.g. `file:../../data/vendor/example-sdk/1.2.3/example-sdk-1.2.3.tgz`),
 * npm semver ranges, `workspace:*`, and `catalog:` return `null`.
 */
export function classifyForbiddenLocalDevSdkSpec(spec: string): string | null {
  if (!spec.startsWith('file:')) return null;
  const raw = spec.slice('file:'.length);
  const normalized = raw.replaceAll('\\', '/');
  if (raw.startsWith('/') || WINDOWS_DRIVE_PATH_RE.test(raw)) {
    return 'absolute file: path';
  }
  if (normalized === '~' || normalized.startsWith('~/')) {
    return 'home-relative file: path';
  }
  if (DEV_SDK_CACHE_SEGMENT_RE.test(normalized)) {
    return 'local dev-sdk cache path';
  }
  if (
    DEV_SDK_PRERELEASE_TARBALL_RE.test(normalized) ||
    normalized.includes(`${CONSUMER_DEV_TARBALL_DIR_REL}/`) ||
    DEV_TARBALL_ANYWHERE_RE.test(normalized)
  ) {
    return 'local dev-sdk prerelease tarball';
  }
  return null;
}

/** Canonical filename for a consumer tarball (`stitchdevkit-dev-<12hex>.tgz`, `stitchdevkit-preview-<12hex>.tgz`). */
export function consumerDevTarballFilename(
  buildHash: string,
  kind: ConsumerDevDeliveryKind = 'dev',
): string {
  return `${DEVKIT_PACKAGE_NAME}-${TARBALL_LOCATIONS[kind].infix}-${buildHash.slice(0, CONSUMER_DEV_SHORT_HASH_LENGTH)}.tgz`;
}

/** Canonical consumer-relative POSIX path to the tarball of a delivery of `kind`. */
export function consumerDevTarballRelativePath(
  buildHash: string,
  kind: ConsumerDevDeliveryKind = 'dev',
): string {
  return `${TARBALL_LOCATIONS[kind].directory}/${consumerDevTarballFilename(buildHash, kind)}`;
}

/** Canonical `file:` dependency spec from `manifestFile` to the dev-delivery tarball under `baseRoot`. */
export function consumerDevTarballSpecForManifest(
  baseRoot: string,
  manifestFile: string,
  buildHash: string,
  kind: ConsumerDevDeliveryKind = 'dev',
): string {
  const tarballAbs = path.join(
    path.resolve(baseRoot),
    consumerDevTarballRelativePath(buildHash, kind),
  );
  const relative = path
    .relative(path.dirname(path.resolve(manifestFile)), tarballAbs)
    .replaceAll('\\', '/');
  return `file:${relative}`;
}

/**
 * Strictly parse a `file:` spec pointing at `<baseRoot>/.devkit/dev-tarballs/stitchdevkit-dev-<12hex>.tgz`.
 * Rejects absolute paths, path aliasing, traversal outside `baseRoot`, or non-canonical paths.
 */
export function parseConsumerDevTarballSpec(input: {
  readonly baseRoot: string;
  readonly manifestFile: string;
  readonly spec: string;
  readonly kind?: ConsumerDevDeliveryKind;
}): {
  readonly shortHash: string;
  readonly tarballAbsolutePath: string;
  readonly tarballRelativePath: string;
} | null {
  if (!input.spec.startsWith('file:')) return null;
  const rawPath = input.spec.slice('file:'.length);
  if (
    rawPath.length === 0 ||
    rawPath.startsWith('/') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0')
  ) {
    return null;
  }
  const resolvedRoot = path.resolve(input.baseRoot);
  const manifestDir = path.dirname(path.resolve(input.manifestFile));
  const resolvedTarball = path.resolve(manifestDir, rawPath);
  const tarballRelativePath = path
    .relative(resolvedRoot, resolvedTarball)
    .replaceAll('\\', '/');
  const kind = input.kind ?? 'dev';
  const expectedPrefix = `${TARBALL_LOCATIONS[kind].directory}/`;
  if (!tarballRelativePath.startsWith(expectedPrefix)) return null;
  const filename = tarballRelativePath.slice(expectedPrefix.length);
  if (filename.includes('/')) return null;
  const match = tarballFilenamePattern(kind).exec(filename);
  const shortHash = match?.[1];
  if (!shortHash) return null;
  const canonicalRaw = path.relative(manifestDir, resolvedTarball).replaceAll('\\', '/');
  if (rawPath !== canonicalRaw) return null;
  return {
    shortHash,
    tarballAbsolutePath: resolvedTarball,
    tarballRelativePath,
  };
}

/** True when a `package.json` dependency spec points at a DevKit preview archive. */
export function isPreviewTarballSpec(spec: string): boolean {
  if (!spec.startsWith('file:')) return false;
  const raw = spec.slice('file:'.length).replaceAll('\\', '/');
  const filename = raw.slice(raw.lastIndexOf('/') + 1);
  return tarballFilenamePattern('preview').test(filename);
}

/** True when a `package.json` dependency spec points at a consumer dev-delivery tarball path. */
export function isDevDeliveryTarballSpec(spec: string): boolean {
  if (!spec.startsWith('file:')) return false;
  const raw = spec.slice('file:'.length).replaceAll('\\', '/');
  return (
    raw.includes(`${CONSUMER_DEV_TARBALL_DIR_REL}/`) || DEV_TARBALL_ANYWHERE_RE.test(raw)
  );
}

/**
 * Judge whether a manifest's `stitchdevkit` spec is admitted under an active consumer dev-delivery.
 * Accepts either the exact canonical `file:` spec pointing to the verified dev tarball (at root or
 * its own matching standalone boundary) or an exact npm semver matching both the dev version and
 * backed-up npm semver (zero version skew for untouched workspace members).
 */
export function matchConsumerDevDeliverySpec(input: {
  readonly manifestFile: string;
  readonly spec: string;
  readonly rootDevDelivery: ActiveConsumerDevDelivery;
  readonly boundaryDevDeliveries?: ReadonlyMap<string, ActiveConsumerDevDelivery>;
}): MatchedConsumerDevDeliverySpec | null {
  const manifestFile = path.resolve(input.manifestFile);
  const fromRoot = parseConsumerDevTarballSpec({
    baseRoot: input.rootDevDelivery.boundaryRoot,
    manifestFile,
    spec: input.spec,
    kind: input.rootDevDelivery.kind,
  });
  if (fromRoot !== null && fromRoot.shortHash === input.rootDevDelivery.shortHash) {
    return {
      kind: 'dev-tarball',
      tarballAbsolutePath: fromRoot.tarballAbsolutePath,
      expectedLockResolvedId: `${DEVKIT_PACKAGE_NAME}@${input.spec.slice('file:'.length)}`,
    };
  }
  const ownBoundary = input.boundaryDevDeliveries?.get(path.dirname(manifestFile));
  if (
    ownBoundary !== undefined &&
    ownBoundary.boundaryRoot !== input.rootDevDelivery.boundaryRoot
  ) {
    const fromBoundary = parseConsumerDevTarballSpec({
      baseRoot: ownBoundary.boundaryRoot,
      manifestFile,
      spec: input.spec,
      kind: ownBoundary.kind,
    });
    if (fromBoundary !== null && fromBoundary.shortHash === ownBoundary.shortHash) {
      return {
        kind: 'dev-tarball',
        tarballAbsolutePath: fromBoundary.tarballAbsolutePath,
        expectedLockResolvedId: `${DEVKIT_PACKAGE_NAME}@${input.spec.slice('file:'.length)}`,
      };
    }
  }
  if (
    SemanticVersionSchema.safeParse(input.spec).success &&
    input.spec === input.rootDevDelivery.version &&
    input.spec === input.rootDevDelivery.backedUpVersion
  ) {
    return { kind: 'matching-npm-semver', version: input.spec };
  }
  return null;
}
