import path from 'node:path';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import {
  extractDevkitManifestSpecs,
  isPreviewTarballSpec,
} from '../../../src/consumer-dev-delivery-spec.ts';
import {
  discoverConsumerManifests,
  isPlainRecord,
  MANIFEST_MAX_BYTES,
  relativePosix,
} from '../../../src/consumer-manifest-discovery.ts';
import { removeJsonProperty } from '../../../src/consumer-update/manifest-edit.ts';
import {
  archiveFromSpec,
  assertConsumerPath,
} from '../../../src/consumer-update/paths.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { stripLegacyTrialCatalogEntry } from '../../../src/legacy-consumer-cleanup.ts';
import {
  isAnyPreviewArchiveSpec,
  isLegacyPackageSpec,
  LEGACY_DEPENDENCY_SECTIONS,
  LEGACY_DEVKIT_PREVIEW_RECEIPT_REL,
  LegacyDevkitPreviewSchema,
  readLegacyJsonOrNull,
} from '../../../src/legacy-consumer-forms.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../src/package-identity.ts';
import {
  canonicalPreviewArchiveRel,
  DEVKIT_PREVIEW_RECEIPT_REL,
  DEVKIT_PREVIEW_TARBALL_DIR_REL,
  PackagePreviewReceiptSchema,
  PREVIEW_SHORT_HASH_LENGTH,
} from '../../../src/package-preview-contract.ts';
import { consumerManifests, installRootsFor } from '../../../src/package-preview-pins.ts';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';

export interface ManifestUpdateEntry {
  file: string;
  relative: string;
  nextContent: string;
}

/** Locate the single legacy DevKit preview archive referenced by receipt or manifests, if regular. */
export async function resolveLegacyPreviewArchive(
  consumerRoot: string,
  files: readonly string[],
): Promise<string | null> {
  const candidates = new Set<string>();
  const oldReceipt = await readLegacyJsonOrNull(
    consumerRoot,
    path.join(consumerRoot, LEGACY_DEVKIT_PREVIEW_RECEIPT_REL),
    MANIFEST_MAX_BYTES,
  );
  const parsedOld = LegacyDevkitPreviewSchema.safeParse(oldReceipt);
  if (parsedOld.success && parsedOld.data.buildHash !== undefined) {
    const shortHash = parsedOld.data.buildHash.slice(0, PREVIEW_SHORT_HASH_LENGTH);
    candidates.add(
      path.join(
        consumerRoot,
        DEVKIT_PREVIEW_TARBALL_DIR_REL,
        `${DEVKIT_PACKAGE_NAME}-preview-${shortHash}.tgz`,
      ),
    );
  }
  for (const file of files) {
    const raw = await readLegacyJsonOrNull(consumerRoot, file, MANIFEST_MAX_BYTES);
    if (!isPlainRecord(raw)) continue;
    for (const section of LEGACY_DEPENDENCY_SECTIONS) {
      const group = raw[section];
      const spec = isPlainRecord(group) ? group[DEVKIT_PACKAGE_NAME] : undefined;
      if (typeof spec !== 'string' || !isAnyPreviewArchiveSpec(spec, DEVKIT_PACKAGE_NAME))
        continue;
      const resolved = archiveFromSpec(file, spec);
      if (resolved !== null) candidates.add(resolved);
    }
  }
  if (candidates.size !== 1) return null;
  const [only] = candidates;
  if (only === undefined) return null;
  const stat = await lstatOrNull(only);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) return null;
  await assertConsumerPath(consumerRoot, only, 'legacy DevKit preview archive');
  return only;
}

/**
 * Strip retired `overrides.stitchdevkit`, top-level legacy `resolutions.stitchdevkit`, and
 * `devkit-trial` catalog entries (including empty/invalid ones) across every manifest and install
 * root, including override-only standalone boundaries.
 */
export async function stripRetiredOverridesAndCatalogs(input: {
  consumerRoot: string;
  manifestUpdates: ManifestUpdateEntry[];
  installRootSet: Set<string>;
  retireReceiptPath: string | null;
  retireArchivePath: string | null;
  cleanupLegacyDevkit: boolean;
}): Promise<void> {
  const {
    consumerRoot,
    manifestUpdates,
    installRootSet,
    retireReceiptPath,
    retireArchivePath,
    cleanupLegacyDevkit,
  } = input;
  const extraFiles = manifestUpdates.map((entry) => entry.file);
  const { roots: allInstallRoots, packageRoots } = await installRootsFor(
    consumerRoot,
    extraFiles,
  );
  const installRootManifests = new Set(
    allInstallRoots.map((installRoot) => path.join(installRoot, 'package.json')),
  );
  const allManifests = [
    ...new Set([...(await consumerManifests(consumerRoot)), ...installRootManifests]),
  ].sort();
  const isRetiredSpec = (file: string, spec: string): boolean =>
    (retireArchivePath !== null && archiveFromSpec(file, spec) === retireArchivePath) ||
    (retireReceiptPath !== null && isAnyPreviewArchiveSpec(spec, DEVKIT_PACKAGE_NAME)) ||
    (cleanupLegacyDevkit &&
      (isLegacyPackageSpec(spec, DEVKIT_PACKAGE_NAME) ||
        isAnyPreviewArchiveSpec(spec, DEVKIT_PACKAGE_NAME) ||
        isPreviewTarballSpec(spec)));

  for (const file of allManifests) {
    const existing = manifestUpdates.find((entry) => entry.file === file);
    let current =
      existing?.nextContent ?? (await readBoundedRegularFile(file, MANIFEST_MAX_BYTES));
    let changed = false;
    const parsed: unknown = JSON.parse(current);
    if (isPlainRecord(parsed)) {
      if (installRootManifests.has(file)) {
        const overrides = parsed.overrides;
        const spec = isPlainRecord(overrides)
          ? overrides[DEVKIT_PACKAGE_NAME]
          : undefined;
        if (typeof spec === 'string' && isRetiredSpec(file, spec)) {
          const updated = removeJsonProperty(
            current,
            ['overrides', DEVKIT_PACKAGE_NAME],
            1,
          );
          if (updated !== null) {
            current = updated;
            changed = true;
          }
        }
      }
      if (cleanupLegacyDevkit) {
        const resolutions = parsed.resolutions;
        const resSpec = isPlainRecord(resolutions)
          ? resolutions[DEVKIT_PACKAGE_NAME]
          : undefined;
        if (typeof resSpec === 'string' && isRetiredSpec(file, resSpec)) {
          const updated = removeJsonProperty(
            current,
            ['resolutions', DEVKIT_PACKAGE_NAME],
            1,
          );
          if (updated !== null) {
            current = updated;
            changed = true;
          }
        }
        const stripped = stripLegacyTrialCatalogEntry(current, DEVKIT_PACKAGE_NAME);
        if (stripped !== null) {
          current = stripped;
          changed = true;
        }
      }
    }
    if (changed) {
      if (existing !== undefined) {
        existing.nextContent = current;
      } else {
        manifestUpdates.push({
          file,
          relative: relativePosix(consumerRoot, file),
          nextContent: current,
        });
      }
      installRootSet.add(packageRoots.get(file) ?? consumerRoot);
    }
  }
}

/**
 * Recover a `consumer-update` plan when the DevKit preview receipt (`DEVKIT_PREVIEW_RECEIPT_REL`)
 * exists but failed
 * validation (for example a fresh `git clone` without `node_modules`, missing/tampered archive,
 * or corrupt receipt). Returns `null` when recovery does not apply so the original refusal stands.
 */
export async function planInvalidDevkitPreviewRecovery(consumerRoot: string): Promise<{
  files: string[];
  installedVersion: string | null;
  retireReceiptPath: string;
  retireArchivePath: string | null;
} | null> {
  const receiptPath = path.join(consumerRoot, DEVKIT_PREVIEW_RECEIPT_REL);
  const receiptStat = await lstatOrNull(receiptPath);
  if (receiptStat === null) return null;
  if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) {
    throw new Error(
      `package-preview-unsafe-path: ${DEVKIT_PREVIEW_RECEIPT_REL} must be a regular file`,
    );
  }
  const { manifests } = await discoverConsumerManifests(consumerRoot, { strict: true });
  const declaring = manifests.flatMap((entry) => {
    if (entry.parsed === null) return [];
    const specs = extractDevkitManifestSpecs(entry.parsed);
    return specs.length > 0 ? [{ file: entry.file, specs }] : [];
  });
  if (declaring.length === 0) return null;
  const allRecoverable = declaring.every((entry) =>
    entry.specs.every(
      (item) =>
        SemanticVersionSchema.safeParse(item.spec).success ||
        isAnyPreviewArchiveSpec(item.spec, DEVKIT_PACKAGE_NAME) ||
        isLegacyPackageSpec(item.spec, DEVKIT_PACKAGE_NAME),
    ),
  );
  if (!allRecoverable) return null;

  const raw = await readLegacyJsonOrNull(consumerRoot, receiptPath, MANIFEST_MAX_BYTES);
  const parsed = PackagePreviewReceiptSchema.safeParse(raw);
  const installedVersion =
    parsed.success && parsed.data.name === DEVKIT_PACKAGE_NAME
      ? parsed.data.npmVersion
      : null;
  let retireArchivePath: string | null = null;
  if (
    parsed.success &&
    parsed.data.name === DEVKIT_PACKAGE_NAME &&
    parsed.data.archive ===
      canonicalPreviewArchiveRel(DEVKIT_PACKAGE_NAME, parsed.data.sha256)
  ) {
    const candidate = path.join(consumerRoot, parsed.data.archive);
    const stat = await lstatOrNull(candidate);
    if (stat !== null && !stat.isSymbolicLink() && stat.isFile()) {
      await assertConsumerPath(consumerRoot, candidate, 'preview archive');
      retireArchivePath = candidate;
    }
  }
  const files = declaring.map((entry) => entry.file).sort();
  if (retireArchivePath === null) {
    retireArchivePath = await resolveLegacyPreviewArchive(consumerRoot, files);
  }
  return { files, installedVersion, retireReceiptPath: receiptPath, retireArchivePath };
}
