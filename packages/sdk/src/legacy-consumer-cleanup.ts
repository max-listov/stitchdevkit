import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { LEGACY_DEV_TARBALL_DIR_REL } from './consumer-dev-delivery-spec.ts';
import {
  discoverConsumerManifests,
  isPlainRecord,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import { removeJsonProperty } from './consumer-update/manifest-edit.ts';
import { assertConsumerPath } from './consumer-update/paths.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import {
  LEGACY_DEV_BACKUP_REL,
  LEGACY_DEVKIT_PREVIEW_RECEIPT_REL,
  LEGACY_RECEIPT_MAX_BYTES,
  LEGACY_TRIAL_CATALOG_NAME,
  LEGACY_TRIAL_DIR_REL,
  LegacyDevkitPreviewSchema,
  legacyCandidateDirs,
  legacyTrialArchivePattern,
  readLegacyJsonOrNull,
} from './legacy-consumer-forms.ts';
import { removeLegacyGitExclude } from './legacy-git-exclude.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  DEVKIT_PREVIEW_TARBALL_DIR_REL,
  PREVIEW_SHORT_HASH_LENGTH,
  packagePreviewSlug,
} from './package-preview-contract.ts';

const LegacyTrialArchiveFieldSchema = z.object({
  schema: z.literal('package-trial/v1'),
  name: z.string().min(1),
  archive: z.string().min(1).optional(),
});

/** Remove `dir` only when it is already empty; returns whether it was removed. */
export async function removeEmptyDir(dir: string): Promise<boolean> {
  try {
    await rmdir(dir);
    return true;
  } catch (error) {
    // tolerates: directory already absent or still holds other packages' files.
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (isMissing(error) || code === 'ENOTEMPTY') return false;
    throw error;
  }
}

/**
 * Remove empty or non-object `catalogs.devkit-trial` and `workspaces.catalogs.devkit-trial` keys,
 * pruning an empty parent `catalogs` object. Returns updated text or `null` when unchanged.
 */
function pruneEmptyOrInvalidLegacyTrialCatalogs(text: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // tolerates: malformed JSON is left untouched for the caller's manifest validator.
    return null;
  }
  if (!isPlainRecord(raw)) return null;
  let current = text;
  let changed = false;
  const targets: Array<{ holder: unknown; path: string[] }> = [
    { holder: raw, path: ['catalogs', LEGACY_TRIAL_CATALOG_NAME] },
    {
      holder: raw.workspaces,
      path: ['workspaces', 'catalogs', LEGACY_TRIAL_CATALOG_NAME],
    },
  ];
  for (const target of targets) {
    if (!isPlainRecord(target.holder) || !isPlainRecord(target.holder.catalogs)) continue;
    if (!Object.hasOwn(target.holder.catalogs, LEGACY_TRIAL_CATALOG_NAME)) continue;
    const catalog = target.holder.catalogs[LEGACY_TRIAL_CATALOG_NAME];
    if (isPlainRecord(catalog) && Object.keys(catalog).length > 0) continue;
    const updated = removeJsonProperty(current, target.path, 1);
    if (updated !== null) {
      current = updated;
      changed = true;
    }
  }
  return changed ? current : null;
}

/**
 * Remove `name` from `catalogs.devkit-trial` and `workspaces.catalogs.devkit-trial`, and prune
 * any empty or non-object `devkit-trial` catalog. Returns updated text or `null` when unchanged.
 */
export function stripLegacyTrialCatalogEntry(text: string, name: string): string | null {
  let current = text;
  let changed = false;
  for (const propertyPath of [
    ['catalogs', LEGACY_TRIAL_CATALOG_NAME, name],
    ['workspaces', 'catalogs', LEGACY_TRIAL_CATALOG_NAME, name],
  ]) {
    const updated = removeJsonProperty(current, propertyPath, 2);
    if (updated !== null) {
      current = updated;
      changed = true;
    }
  }
  const pruned = pruneEmptyOrInvalidLegacyTrialCatalogs(current);
  if (pruned !== null) {
    current = pruned;
    changed = true;
  }
  return changed ? current : null;
}

async function assertRegularDirOrAbsent(dir: string, label: string): Promise<boolean> {
  const stat = await lstatOrNull(dir);
  if (stat === null) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `package-preview-unsafe-path: ${label} must be a regular directory (not a symlink or file)`,
    );
  }
  return true;
}

/**
 * Remove retired trial and dev-delivery artifacts belonging solely to `name`, plus their matching
 * lines in `.git/info/exclude`. Always call only after `bun install` has succeeded.
 * Returns whether at least one artifact was removed.
 */
export async function cleanupLegacyFormsForPackage(
  rootInput: string,
  name: string,
  options: { readonly removeLegacyPreviewArchive?: boolean } = {},
): Promise<boolean> {
  const root = path.resolve(rootInput);
  const slug = packagePreviewSlug(name);
  const trialDir = path.join(root, LEGACY_TRIAL_DIR_REL);
  const archivePattern = legacyTrialArchivePattern(slug);
  let removedAny = false;

  if (await assertRegularDirOrAbsent(trialDir, LEGACY_TRIAL_DIR_REL)) {
    const receiptPath = path.join(trialDir, `${slug}.json`);
    const raw = await readLegacyJsonOrNull(root, receiptPath, LEGACY_RECEIPT_MAX_BYTES);
    const parsed = LegacyTrialArchiveFieldSchema.safeParse(raw);
    if (
      parsed.success &&
      parsed.data.name === name &&
      parsed.data.archive !== undefined
    ) {
      const candidate = path.resolve(root, parsed.data.archive);
      const rel = relativePosix(root, candidate);
      if (
        rel.startsWith(`${LEGACY_TRIAL_DIR_REL}/`) &&
        archivePattern.test(path.basename(candidate))
      ) {
        await assertConsumerPath(root, candidate, 'legacy trial archive');
        if ((await lstatOrNull(candidate)) !== null) {
          await rm(candidate, { force: true });
          removedAny = true;
        }
      }
    }
    if ((await lstatOrNull(receiptPath)) !== null) {
      await assertConsumerPath(root, receiptPath, 'legacy trial receipt');
      await rm(receiptPath, { force: true });
      removedAny = true;
    }
    for (const entry of await readdirOrEmpty(trialDir)) {
      if (!archivePattern.test(entry)) continue;
      const candidate = path.join(trialDir, entry);
      await assertConsumerPath(root, candidate, 'legacy trial archive');
      await rm(candidate, { force: true });
      removedAny = true;
    }
    if ((await readdirOrEmpty(trialDir)).length === 0) {
      await assertConsumerPath(root, trialDir, 'legacy trial directory');
      if (await removeEmptyDir(trialDir)) {
        await removeLegacyGitExclude(root, [`${LEGACY_TRIAL_DIR_REL}/`]);
      }
    }
  }

  if (name !== DEVKIT_PACKAGE_NAME) return removedAny;

  const { manifests } = await discoverConsumerManifests(root, { strict: false });
  for (const dir of legacyCandidateDirs(root, manifests)) {
    const relPrefix = dir === root ? '' : `${relativePosix(root, dir)}/`;
    let hadDevDelivery = false;
    const backupFile = path.join(dir, LEGACY_DEV_BACKUP_REL);
    if ((await lstatOrNull(backupFile)) !== null) {
      hadDevDelivery = true;
      await assertConsumerPath(root, backupFile, 'legacy dev-delivery backup');
      await rm(backupFile, { force: true });
      removedAny = true;
    }
    const tarballDir = path.join(dir, LEGACY_DEV_TARBALL_DIR_REL);
    if (
      await assertRegularDirOrAbsent(
        tarballDir,
        `${relPrefix}${LEGACY_DEV_TARBALL_DIR_REL}`,
      )
    ) {
      hadDevDelivery = true;
      await assertConsumerPath(root, tarballDir, 'legacy dev-delivery tarball directory');
      await rm(tarballDir, { recursive: true, force: true });
      removedAny = true;
    }
    if (hadDevDelivery) {
      await removeLegacyGitExclude(dir, [
        LEGACY_DEV_BACKUP_REL,
        `${LEGACY_DEV_TARBALL_DIR_REL}/`,
      ]);
    }

    const oldPreviewFile = path.join(dir, LEGACY_DEVKIT_PREVIEW_RECEIPT_REL);
    if ((await lstatOrNull(oldPreviewFile)) !== null) {
      if (options.removeLegacyPreviewArchive) {
        const raw = await readLegacyJsonOrNull(root, oldPreviewFile, 1_048_576);
        const parsed = LegacyDevkitPreviewSchema.safeParse(raw);
        if (parsed.success && parsed.data.buildHash !== undefined) {
          const shortHash = parsed.data.buildHash.slice(0, PREVIEW_SHORT_HASH_LENGTH);
          const filename = `${DEVKIT_PACKAGE_NAME}-preview-${shortHash}.tgz`;
          for (const base of dir === root ? [root] : [dir, root]) {
            const archiveAbs = path.join(base, DEVKIT_PREVIEW_TARBALL_DIR_REL, filename);
            const archiveStat = await lstatOrNull(archiveAbs);
            if (archiveStat !== null && !archiveStat.isSymbolicLink()) {
              await assertConsumerPath(root, archiveAbs, 'legacy DevKit preview archive');
              await rm(archiveAbs, { force: true });
              await removeEmptyDir(path.join(base, DEVKIT_PREVIEW_TARBALL_DIR_REL));
              removedAny = true;
              break;
            }
          }
        }
      }
      await assertConsumerPath(root, oldPreviewFile, 'legacy DevKit preview receipt');
      await rm(oldPreviewFile, { force: true });
      removedAny = true;
    }
  }
  return removedAny;
}
