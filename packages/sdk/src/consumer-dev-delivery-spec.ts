import path from 'node:path';
import type { z } from 'zod';
import { isPlainRecord } from './consumer-manifest-discovery.ts';
import { fileSpec } from './consumer-update/paths.ts';
import {
  type DependencySection,
  INSTALL_DEPENDENCY_SECTIONS,
  type PackageSectionsSchema,
} from './consumer-update/schemas.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  DEVKIT_PREVIEW_TARBALL_DIR_REL,
  type PACKAGE_PREVIEW_SCHEMA,
  PREVIEW_SHORT_HASH_LENGTH,
} from './package-preview-contract.ts';

export const LEGACY_DEV_TARBALL_DIR_REL = '.devkit/dev-tarballs';

const PREVIEW_TARBALL_FILENAME_RE = new RegExp(
  `^${DEVKIT_PACKAGE_NAME}-preview-([0-9a-f]{${PREVIEW_SHORT_HASH_LENGTH}})\\.tgz$`,
  'u',
);
const DEV_TARBALL_ANYWHERE_RE = new RegExp(
  `(?:^|/)${DEVKIT_PACKAGE_NAME}-dev-[0-9a-f]{${PREVIEW_SHORT_HASH_LENGTH}}\\.tgz$`,
  'u',
);
const DEV_TARBALL_DIR_SEGMENT_RE = /(?:^|\/)\.devkit\/dev-tarballs(?:\/|$)/u;
const DEV_SDK_CACHE_SEGMENT_RE = /(?:^|\/)dev-sdk(?:\/|$)/u;
const DEV_SDK_PRERELEASE_TARBALL_RE = /-dev\.s[0-9a-f]{12}\.tgz$/u;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/u;

type ManifestDependencySection =
  | DependencySection
  | 'overrides'
  | 'resolutions'
  | 'catalog'
  | 'catalogs'
  | 'workspaces.catalog'
  | 'workspaces.catalogs';

interface ManifestDependencyEntry {
  readonly section: ManifestDependencySection;
  readonly name: string;
  readonly spec: string;
}

export interface ActiveConsumerDevDelivery {
  readonly kind: 'preview';
  readonly schema: typeof PACKAGE_PREVIEW_SCHEMA;
  readonly boundaryRoot: string;
  readonly buildHash: string;
  readonly shortHash: string;
  readonly version: string;
  readonly backedUpVersion: string | null;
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
  | { readonly status: 'active'; readonly rootDevDelivery: ActiveConsumerDevDelivery }
  | { readonly status: 'invalid'; readonly reason: string };

interface MatchedConsumerDevDeliverySpec {
  readonly kind: 'dev-tarball';
  readonly tarballAbsolutePath: string;
  readonly expectedLockResolvedId: string;
}

/**
 * Installed `stitchdevkit` declarations in a manifest or lockfile workspace entry. Excludes
 * `peerDependencies` so library packages can publish a peer compatibility range alongside a
 * concrete `devDependencies` or `dependencies` pin.
 */
export function extractDevkitManifestSpecs(
  sections: z.infer<typeof PackageSectionsSchema>,
): Array<{ section: DependencySection; spec: string }> {
  const matched: Array<{ section: DependencySection; spec: string }> = [];
  for (const section of INSTALL_DEPENDENCY_SECTIONS) {
    const spec = sections[section]?.[DEVKIT_PACKAGE_NAME];
    if (spec !== undefined) matched.push({ section, spec });
  }
  return matched;
}

function collectOverrideSpecs(
  record: Record<string, unknown>,
  section: 'overrides' | 'resolutions',
  prefix: string,
  out: ManifestDependencyEntry[],
): void {
  for (const [key, value] of Object.entries(record)) {
    const name = prefix.length > 0 ? `${prefix} > ${key}` : key;
    if (typeof value === 'string') {
      out.push({ section, name, spec: value });
    } else if (isPlainRecord(value)) {
      collectOverrideSpecs(value, section, name, out);
    }
  }
}

function collectCatalogSpecs(
  holder: Record<string, unknown>,
  catalogSection: 'catalog' | 'workspaces.catalog',
  catalogsSection: 'catalogs' | 'workspaces.catalogs',
  out: ManifestDependencyEntry[],
): void {
  const defaultCatalog = holder.catalog;
  if (isPlainRecord(defaultCatalog)) {
    for (const [name, value] of Object.entries(defaultCatalog)) {
      if (typeof value === 'string') {
        out.push({ section: catalogSection, name, spec: value });
      }
    }
  }
  const namedCatalogs = holder.catalogs;
  if (isPlainRecord(namedCatalogs)) {
    for (const [catalogName, entries] of Object.entries(namedCatalogs)) {
      if (!isPlainRecord(entries)) continue;
      for (const [name, value] of Object.entries(entries)) {
        if (typeof value === 'string') {
          out.push({
            section: catalogsSection,
            name: `${catalogName} > ${name}`,
            spec: value,
          });
        }
      }
    }
  }
}

/**
 * Extract every declared dependency spec across `dependencies`, `devDependencies`,
 * `optionalDependencies`, `peerDependencies`, `overrides` (including nested override maps),
 * `resolutions`, and `catalog` / `catalogs` (both top-level and under `workspaces`).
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
  if (isPlainRecord(rawManifest.overrides)) {
    collectOverrideSpecs(rawManifest.overrides, 'overrides', '', entries);
  }
  if (isPlainRecord(rawManifest.resolutions)) {
    collectOverrideSpecs(rawManifest.resolutions, 'resolutions', '', entries);
  }
  collectCatalogSpecs(rawManifest, 'catalog', 'catalogs', entries);
  if (isPlainRecord(rawManifest.workspaces)) {
    collectCatalogSpecs(
      rawManifest.workspaces,
      'workspaces.catalog',
      'workspaces.catalogs',
      entries,
    );
  }
  return entries;
}

/** True when a `package.json` dependency spec points at a retired `.devkit/dev-tarballs/` tarball. */
export function isLegacyDevDeliverySpec(spec: string): boolean {
  if (!spec.startsWith('file:')) return false;
  const raw = spec.slice('file:'.length).replaceAll('\\', '/');
  return DEV_TARBALL_DIR_SEGMENT_RE.test(raw) || DEV_TARBALL_ANYWHERE_RE.test(raw);
}

/**
 * Classify whether a `package.json` dependency spec points at a forbidden local dev-SDK
 * artifact (absolute or home-relative `file:` path, `dev-sdk` cache path, or `-dev.s<12hex>.tgz`
 * / `.devkit/dev-tarballs/` prerelease tarball).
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
  if (DEV_SDK_PRERELEASE_TARBALL_RE.test(normalized) || isLegacyDevDeliverySpec(spec)) {
    return 'local dev-sdk prerelease tarball';
  }
  return null;
}

/**
 * Strictly parse a `file:` spec pointing at `<baseRoot>/vendor/stitchdevkit/stitchdevkit-preview-<12hex>.tgz`.
 * Requires the exact canonical `fileSpec` relative path (`file:./vendor/...` at root, `file:../../vendor/...` nested).
 */
export function parseConsumerDevTarballSpec(input: {
  readonly baseRoot: string;
  readonly manifestFile: string;
  readonly spec: string;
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
  const manifestFile = path.resolve(input.manifestFile);
  const resolvedTarball = path.resolve(path.dirname(manifestFile), rawPath);
  const tarballRelativePath = path
    .relative(resolvedRoot, resolvedTarball)
    .replaceAll('\\', '/');
  const expectedPrefix = `${DEVKIT_PREVIEW_TARBALL_DIR_REL}/`;
  if (!tarballRelativePath.startsWith(expectedPrefix)) return null;
  const filename = tarballRelativePath.slice(expectedPrefix.length);
  if (filename.includes('/')) return null;
  const match = PREVIEW_TARBALL_FILENAME_RE.exec(filename);
  const shortHash = match?.[1];
  if (!shortHash) return null;
  if (input.spec !== fileSpec(manifestFile, resolvedTarball)) return null;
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
  return PREVIEW_TARBALL_FILENAME_RE.test(filename);
}

/**
 * Judge whether a manifest's `stitchdevkit` spec matches the active consumer DevKit preview.
 * Every declaring manifest must carry the exact canonical `fileSpec` to the preview archive.
 */
export function matchConsumerDevDeliverySpec(input: {
  readonly manifestFile: string;
  readonly spec: string;
  readonly rootDevDelivery: ActiveConsumerDevDelivery;
}): MatchedConsumerDevDeliverySpec | null {
  const fromRoot = parseConsumerDevTarballSpec({
    baseRoot: input.rootDevDelivery.boundaryRoot,
    manifestFile: input.manifestFile,
    spec: input.spec,
  });
  if (fromRoot !== null && fromRoot.shortHash === input.rootDevDelivery.shortHash) {
    return {
      kind: 'dev-tarball',
      tarballAbsolutePath: fromRoot.tarballAbsolutePath,
      expectedLockResolvedId: `${DEVKIT_PACKAGE_NAME}@${input.spec.slice('file:'.length)}`,
    };
  }
  return null;
}
