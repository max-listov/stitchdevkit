import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import {
  isLegacyDevDeliverySpec,
  LEGACY_DEV_TARBALL_DIR_REL,
} from './consumer-dev-delivery-spec.ts';
import {
  discoverConsumerManifests,
  isPlainRecord,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import { assertConsumerPath } from './consumer-update/paths.ts';
import type { DependencySection } from './consumer-update/schemas.ts';
import { escapeRegExp } from './dev-sdk/contract.ts';
import { lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  PREVIEW_SHORT_HASH_LENGTH,
  packagePreviewSlug,
} from './package-preview-contract.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

export const LEGACY_TRIAL_DIR_REL = '.devkit/trials';
export const LEGACY_TRIAL_CATALOG_NAME = 'devkit-trial';
export const LEGACY_DEV_BACKUP_REL = '.devkit/dev-delivery-restore.json';
export const LEGACY_DEVKIT_PREVIEW_RECEIPT_REL = '.devkit/devkit-preview.json';

/** Legacy trial and dev-delivery receipts embedded full lockfiles, so reads allow up to 64 MiB. */
export const LEGACY_RECEIPT_MAX_BYTES = 64 * 1024 * 1024;
const LEGACY_HEX_HASH_RE = /^[0-9a-f]{12,128}$/u;
export const LEGACY_DEPENDENCY_SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const LEGACY_CANONICAL_EXTRA_DIRS = ['scripts/release', 'scripts/releases'];

const LEGACY_TRIAL_CATALOG_SPEC = `catalog:${LEGACY_TRIAL_CATALOG_NAME}`;
const LEGACY_TRIAL_DIR_SEGMENT_RE = /(?:^|\/)\.devkit\/trials(?:\/|$)/u;

export interface LegacyOriginalPins {
  readonly hasLegacy: boolean;
  readonly npmVersion: string | null;
  readonly declaredSpecs: Record<string, string> | undefined;
}

export const LegacyTrialReceiptSchema = z.object({
  schema: z.literal('package-trial/v1'),
  name: z.string().min(1),
  archive: z.string().min(1).optional(),
  packageJson: z.string(),
  extraPackageJsons: z.record(z.string().min(1), z.string()).optional(),
  addedRootPin: z.object({ spec: z.string().min(1) }).optional(),
});

const LegacyDevBackupSchema = z.object({
  schema: z.literal('consumer-dev-delivery-backup/v1'),
  buildHash: z.string().regex(LEGACY_HEX_HASH_RE).optional(),
  packageJson: z.string(),
  extraPackageJsons: z.record(z.string().min(1), z.string()).optional(),
});

export const LegacyDevkitPreviewSchema = z.object({
  schema: z.literal('consumer-devkit-preview/v1'),
  buildHash: z.string().regex(LEGACY_HEX_HASH_RE).optional(),
  npmVersion: SemanticVersionSchema.optional(),
});

/** True when a manifest spec points at a retired `.devkit/trials/` archive or `devkit-trial` catalog. */
export function isLegacyTrialSpec(spec: string): boolean {
  if (spec === LEGACY_TRIAL_CATALOG_SPEC) return true;
  if (!spec.startsWith('file:')) return false;
  return LEGACY_TRIAL_DIR_SEGMENT_RE.test(
    spec.slice('file:'.length).replaceAll('\\', '/'),
  );
}

/** True when a manifest spec for `name` belongs to a retired trial or dev-delivery form. */
export function isLegacyPackageSpec(spec: string, name: string): boolean {
  return (
    isLegacyTrialSpec(spec) ||
    (name === DEVKIT_PACKAGE_NAME && isLegacyDevDeliverySpec(spec))
  );
}

/** True when a spec points at any `vendor/<slug>/<slug>-preview-<12hex>.tgz` archive. */
export function isAnyPreviewArchiveSpec(spec: string, slug: string): boolean {
  if (!spec.startsWith('file:')) return false;
  const normalized = spec.slice('file:'.length).replaceAll('\\', '/');
  const pattern = new RegExp(
    `(?:^|/)vendor/${escapeRegExp(slug)}/${escapeRegExp(slug)}-preview-[0-9a-f]{${PREVIEW_SHORT_HASH_LENGTH}}\\.tgz$`,
    'u',
  );
  return pattern.test(normalized);
}

/** Strict filename pattern for a retired `.devkit/trials/<slug>-<12hex>.tgz` archive. */
export function legacyTrialArchivePattern(slug: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(slug)}-[0-9a-f]{${PREVIEW_SHORT_HASH_LENGTH}}\\.tgz$`,
    'u',
  );
}

/** Safely read and JSON-parse a bounded regular file inside `root`, returning `null` on absence or error. */
export async function readLegacyJsonOrNull(
  root: string,
  file: string,
  maxBytes = LEGACY_RECEIPT_MAX_BYTES,
): Promise<unknown> {
  try {
    await assertConsumerPath(root, file, 'legacy receipt');
    const text = await readBoundedRegularFileOrNull(file, maxBytes);
    if (text === null) return null;
    return JSON.parse(text);
  } catch {
    // tolerates: missing, symlinked, empty, oversized or malformed legacy receipts are reported without crashing inspection.
    return null;
  }
}

/** True when a manifest object holds an entry for `name` inside either `devkit-trial` catalog. */
export function hasLegacyTrialCatalogEntry(raw: unknown, name: string): boolean {
  if (!isPlainRecord(raw)) return false;
  for (const holder of [raw, raw.workspaces]) {
    if (!isPlainRecord(holder) || !isPlainRecord(holder.catalogs)) continue;
    const catalog = holder.catalogs[LEGACY_TRIAL_CATALOG_NAME];
    if (isPlainRecord(catalog) && Object.hasOwn(catalog, name)) return true;
  }
  return false;
}

/** True when a manifest object holds an empty or non-object `devkit-trial` catalog. */
export function hasEmptyOrInvalidLegacyTrialCatalog(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  for (const holder of [raw, raw.workspaces]) {
    if (!isPlainRecord(holder) || !isPlainRecord(holder.catalogs)) continue;
    if (!Object.hasOwn(holder.catalogs, LEGACY_TRIAL_CATALOG_NAME)) continue;
    const catalog = holder.catalogs[LEGACY_TRIAL_CATALOG_NAME];
    if (!isPlainRecord(catalog) || Object.keys(catalog).length === 0) return true;
  }
  return false;
}

/** Sorted directories holding consumer manifests plus canonical `scripts/release(s)` roots. */
export function legacyCandidateDirs(
  root: string,
  manifests: ReadonlyArray<{ readonly file: string }>,
): string[] {
  const dirs = new Set<string>([root]);
  for (const manifest of manifests) dirs.add(path.dirname(manifest.file));
  for (const rel of LEGACY_CANONICAL_EXTRA_DIRS) dirs.add(path.join(root, rel));
  return [...dirs].sort();
}

function findDeclaredSpecInJsonText(text: string, name: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // tolerates: corrupted embedded manifest snapshot cannot supply a restored spec.
    return null;
  }
  if (!isPlainRecord(raw)) return null;
  for (const section of LEGACY_DEPENDENCY_SECTIONS) {
    const group = raw[section];
    if (!isPlainRecord(group)) continue;
    const spec = group[name];
    if (typeof spec === 'string' && spec.length > 0) return spec;
  }
  return null;
}

function uniqueExactSemver(specs: readonly string[]): string | null {
  const exact = [
    ...new Set(specs.filter((spec) => SemanticVersionSchema.safeParse(spec).success)),
  ];
  return exact.length === 1 ? (exact[0] ?? null) : null;
}

async function readLegacyDevkitBackups(
  root: string,
  recordCandidate: (relative: string, spec: string | null) => void,
): Promise<{ hasLegacy: boolean; npmVersion: string | null }> {
  let hasLegacy = false;
  let npmVersion: string | null = null;
  const discovered = await discoverConsumerManifests(root, { strict: false });
  for (const dir of legacyCandidateDirs(root, discovered.manifests)) {
    const backupFile = path.join(dir, LEGACY_DEV_BACKUP_REL);
    if ((await lstatOrNull(backupFile)) !== null) {
      hasLegacy = true;
      const raw = await readLegacyJsonOrNull(root, backupFile, LEGACY_RECEIPT_MAX_BYTES);
      const parsed = LegacyDevBackupSchema.safeParse(raw);
      if (parsed.success) {
        const prefix = dir === root ? '' : `${relativePosix(root, dir)}/`;
        recordCandidate(
          `${prefix}package.json`,
          findDeclaredSpecInJsonText(parsed.data.packageJson, DEVKIT_PACKAGE_NAME),
        );
        for (const [rel, text] of Object.entries(parsed.data.extraPackageJsons ?? {})) {
          const normalized = rel.replaceAll('\\', '/').replace(/^\.\//u, '');
          recordCandidate(
            `${prefix}${normalized}`,
            findDeclaredSpecInJsonText(text, DEVKIT_PACKAGE_NAME),
          );
        }
      }
    }
    const oldPreviewFile = path.join(dir, LEGACY_DEVKIT_PREVIEW_RECEIPT_REL);
    if ((await lstatOrNull(oldPreviewFile)) !== null) {
      hasLegacy = true;
      const raw = await readLegacyJsonOrNull(root, oldPreviewFile, 1_048_576);
      const parsed = LegacyDevkitPreviewSchema.safeParse(raw);
      if (parsed.success && parsed.data.npmVersion !== undefined) {
        npmVersion ??= parsed.data.npmVersion;
      }
    }
    if ((await lstatOrNull(path.join(dir, LEGACY_DEV_TARBALL_DIR_REL))) !== null) {
      hasLegacy = true;
    }
  }
  return { hasLegacy, npmVersion };
}

/**
 * Best-effort extraction of original pre-legacy package specs and npm version for `name`.
 * Legacy and preview specs are never returned; `declaredSpecs` is omitted unless every declaring
 * manifest resolves to a non-legacy, non-preview spec (so `retire` asks for `--version`).
 */
export async function readLegacyOriginalPins(
  rootInput: string,
  name: string,
  declaringFiles: readonly string[],
): Promise<LegacyOriginalPins> {
  const root = path.resolve(rootInput);
  const slug = packagePreviewSlug(name);
  const candidates = new Map<string, string>();
  let hasLegacy = false;
  let legacyNpmVersion: string | null = null;

  const recordCandidate = (relative: string, spec: string | null) => {
    if (
      spec === null ||
      isLegacyPackageSpec(spec, name) ||
      isAnyPreviewArchiveSpec(spec, slug)
    ) {
      return;
    }
    if (!candidates.has(relative)) candidates.set(relative, spec);
  };

  const trialDir = path.join(root, LEGACY_TRIAL_DIR_REL);
  const trialDirStat = await lstatOrNull(trialDir);
  const trialDirRegular =
    trialDirStat !== null && !trialDirStat.isSymbolicLink() && trialDirStat.isDirectory();
  if (trialDirRegular) {
    const trialFile = path.join(trialDir, `${slug}.json`);
    if ((await lstatOrNull(trialFile)) !== null) {
      hasLegacy = true;
      const raw = await readLegacyJsonOrNull(root, trialFile, LEGACY_RECEIPT_MAX_BYTES);
      const parsed = LegacyTrialReceiptSchema.safeParse(raw);
      if (parsed.success && parsed.data.name === name) {
        if (parsed.data.addedRootPin !== undefined) {
          recordCandidate('package.json', parsed.data.addedRootPin.spec);
        }
        recordCandidate(
          'package.json',
          findDeclaredSpecInJsonText(parsed.data.packageJson, name),
        );
        for (const [rel, text] of Object.entries(parsed.data.extraPackageJsons ?? {})) {
          const normalized = rel.replaceAll('\\', '/').replace(/^\.\//u, '');
          recordCandidate(normalized, findDeclaredSpecInJsonText(text, name));
        }
      }
    }
    const archivePattern = legacyTrialArchivePattern(slug);
    let trialEntries: string[] = [];
    try {
      trialEntries = await readdirOrEmpty(trialDir);
    } catch {
      // tolerates: unreadable legacy trial directory is reported by inspectLegacyConsumerForms.
    }
    if (trialEntries.some((entry) => archivePattern.test(entry))) {
      hasLegacy = true;
    }
  }

  if (name === DEVKIT_PACKAGE_NAME) {
    const devkit = await readLegacyDevkitBackups(root, recordCandidate);
    if (devkit.hasLegacy) hasLegacy = true;
    legacyNpmVersion = devkit.npmVersion;
  }

  const declaringRels = declaringFiles.map((file) => relativePosix(root, file));
  for (const file of declaringFiles) {
    const rel = relativePosix(root, file);
    if (candidates.has(rel)) continue;
    const raw = await readLegacyJsonOrNull(root, file, 1_048_576);
    if (!isPlainRecord(raw)) continue;
    for (const section of LEGACY_DEPENDENCY_SECTIONS) {
      const group = raw[section];
      if (!isPlainRecord(group)) continue;
      const spec = group[name];
      if (typeof spec === 'string') {
        if (isLegacyPackageSpec(spec, name)) hasLegacy = true;
        recordCandidate(rel, spec);
        break;
      }
    }
  }

  if (name === DEVKIT_PACKAGE_NAME && legacyNpmVersion !== null) {
    for (const rel of declaringRels) {
      if (!candidates.has(rel)) candidates.set(rel, legacyNpmVersion);
    }
  }

  const declaredSpecs: Record<string, string> | undefined =
    declaringRels.length > 0 && declaringRels.every((rel) => candidates.has(rel))
      ? Object.fromEntries(declaringRels.map((rel) => [rel, candidates.get(rel) ?? '']))
      : undefined;

  const rootCandidate = candidates.get('package.json');
  const npmVersion =
    rootCandidate !== undefined && SemanticVersionSchema.safeParse(rootCandidate).success
      ? rootCandidate
      : (uniqueExactSemver([...candidates.values()]) ?? legacyNpmVersion);

  return { hasLegacy, npmVersion, declaredSpecs };
}
