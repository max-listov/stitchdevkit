import path from 'node:path';
import {
  extractAllManifestDependencySpecs,
  isLegacyDevDeliverySpec,
  LEGACY_DEV_TARBALL_DIR_REL,
} from './consumer-dev-delivery-spec.ts';
import {
  type DiscoveredConsumerManifest,
  discoverConsumerManifests,
  isPlainRecord,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import { archiveFromSpec, assertConsumerPath } from './consumer-update/paths.ts';
import { lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import {
  isAnyPreviewArchiveSpec,
  isLegacyTrialSpec,
  LEGACY_DEPENDENCY_SECTIONS,
  LEGACY_DEV_BACKUP_REL,
  LEGACY_DEVKIT_PREVIEW_RECEIPT_REL,
  LEGACY_RECEIPT_MAX_BYTES,
  LEGACY_TRIAL_CATALOG_NAME,
  LEGACY_TRIAL_DIR_REL,
  LegacyDevkitPreviewSchema,
  LegacyTrialReceiptSchema,
  legacyCandidateDirs,
  legacyTrialArchivePattern,
  readLegacyJsonOrNull,
  readLegacyOriginalPins,
} from './legacy-consumer-forms.ts';
import { PackageIdentitySchema } from './package-archive.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  DEVKIT_PREVIEW_RECEIPT_REL,
  DEVKIT_PREVIEW_TARBALL_DIR_REL,
  PREVIEW_SHORT_HASH_LENGTH,
  packagePreviewSlug,
} from './package-preview-contract.ts';

const LEGACY_DEV_TARBALL_NAME_RE = new RegExp(
  `^${DEVKIT_PACKAGE_NAME}-dev-[0-9a-f]{${PREVIEW_SHORT_HASH_LENGTH}}\\.tgz$`,
  'u',
);

export interface LegacyConsumerFormFinding {
  readonly kind: 'trial' | 'dev-delivery' | 'devkit-preview';
  readonly packageName: string | null;
  readonly location: string;
  readonly detail: string;
  readonly migrationCommand: string;
}

type AddFinding = (key: string, finding: LegacyConsumerFormFinding) => void;

async function isRegularConsumerFile(root: string, file: string): Promise<boolean> {
  try {
    await assertConsumerPath(root, file, 'legacy archive');
    const stat = await lstatOrNull(file);
    return stat !== null && !stat.isSymbolicLink() && stat.isFile();
  } catch {
    // tolerates: escaping or symlinked legacy archive candidates are treated as absent for migration commands.
    return false;
  }
}

async function resolveArchiveRel(
  root: string,
  manifestFile: string,
  spec: string,
): Promise<string | null> {
  const resolved = archiveFromSpec(manifestFile, spec);
  if (resolved === null) return null;
  return (await isRegularConsumerFile(root, resolved))
    ? relativePosix(root, resolved)
    : null;
}

function declaringFilesFor(
  manifests: readonly DiscoveredConsumerManifest[],
  name: string,
): string[] {
  return manifests
    .filter((entry) => {
      if (!isPlainRecord(entry.raw)) return false;
      const raw = entry.raw;
      return LEGACY_DEPENDENCY_SECTIONS.some((section) => {
        const group = raw[section];
        return isPlainRecord(group) && typeof group[name] === 'string';
      });
    })
    .map((entry) => entry.file);
}

function isValidPackageName(value: string): boolean {
  return PackageIdentitySchema.shape.name.safeParse(value).success;
}

async function readdirSafely(
  dir: string,
): Promise<{ ok: true; entries: string[] } | { ok: false; reason: string }> {
  try {
    return { ok: true, entries: (await readdirOrEmpty(dir)).sort() };
  } catch (error) {
    // tolerates: unreadable legacy directory is surfaced as a blocking doctor finding rather than crashing.
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function buildPackageMigrationCommand(
  root: string,
  manifests: readonly DiscoveredConsumerManifest[],
  name: string,
  archiveRel: string | null,
): Promise<string> {
  const parts: string[] = [];
  if (archiveRel !== null) parts.push(`devkit preview add ${archiveRel} --confirm`);
  const declaring = declaringFilesFor(manifests, name);
  if (name === DEVKIT_PACKAGE_NAME) {
    parts.push(
      declaring.length === 0
        ? `devkit preview retire ${DEVKIT_PACKAGE_NAME} --confirm`
        : 'devkit consumer-update .',
    );
  } else {
    const pins = await readLegacyOriginalPins(root, name, declaring);
    parts.push(
      pins.declaredSpecs !== undefined || declaring.length === 0
        ? `devkit preview retire ${name} --confirm`
        : `devkit preview retire ${name} --version <version> --confirm`,
    );
  }
  return parts.join(' or ');
}

function inspectTrialCatalogContainer(
  holder: unknown,
  label: string,
): {
  present: boolean;
  entries: Array<{ name: string; spec: string | null }>;
  label: string;
} {
  if (!isPlainRecord(holder) || !isPlainRecord(holder.catalogs)) {
    return { present: false, entries: [], label };
  }
  if (!Object.hasOwn(holder.catalogs, LEGACY_TRIAL_CATALOG_NAME)) {
    return { present: false, entries: [], label };
  }
  const catalog = holder.catalogs[LEGACY_TRIAL_CATALOG_NAME];
  if (!isPlainRecord(catalog)) return { present: true, entries: [], label };
  return {
    present: true,
    label,
    entries: Object.entries(catalog).map(([name, value]) => ({
      name,
      spec: typeof value === 'string' ? value : null,
    })),
  };
}

async function scanTrialDirectory(
  root: string,
  manifests: readonly DiscoveredConsumerManifest[],
  addFinding: AddFinding,
): Promise<void> {
  const trialDir = path.join(root, LEGACY_TRIAL_DIR_REL);
  const trialStat = await lstatOrNull(trialDir);
  if (trialStat === null) return;
  if (trialStat.isSymbolicLink() || !trialStat.isDirectory()) {
    addFinding('trial-dir', {
      kind: 'trial',
      packageName: null,
      location: LEGACY_TRIAL_DIR_REL,
      detail: `retired trial path ${LEGACY_TRIAL_DIR_REL} is not a regular directory`,
      migrationCommand: `rm -f ${LEGACY_TRIAL_DIR_REL}`,
    });
    return;
  }
  const read = await readdirSafely(trialDir);
  if (!read.ok) {
    addFinding('trial-dir', {
      kind: 'trial',
      packageName: null,
      location: LEGACY_TRIAL_DIR_REL,
      detail: `retired trial directory ${LEGACY_TRIAL_DIR_REL} cannot be read (${read.reason})`,
      migrationCommand: `rm -rf ${LEGACY_TRIAL_DIR_REL}`,
    });
    return;
  }
  const entries = read.entries;
  const matchedArchives = new Set<string>();
  let recordedAny = false;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    recordedAny = true;
    const raw = await readLegacyJsonOrNull(
      root,
      path.join(trialDir, entry),
      LEGACY_RECEIPT_MAX_BYTES,
    );
    const parsed = LegacyTrialReceiptSchema.safeParse(raw);
    const packageName = parsed.success ? parsed.data.name : null;
    const slug = packageName ? packagePreviewSlug(packageName) : entry.slice(0, -5);
    let archiveRel: string | null = null;
    if (parsed.success && parsed.data.archive !== undefined) {
      const candidate = path.resolve(root, parsed.data.archive);
      const rel = relativePosix(root, candidate);
      if (
        rel.startsWith(`${LEGACY_TRIAL_DIR_REL}/`) &&
        (await isRegularConsumerFile(root, candidate))
      ) {
        archiveRel = rel;
        matchedArchives.add(rel);
      }
    }
    if (archiveRel === null) {
      const found = entries.find((item) => legacyTrialArchivePattern(slug).test(item));
      if (found && (await isRegularConsumerFile(root, path.join(trialDir, found)))) {
        archiveRel = `${LEGACY_TRIAL_DIR_REL}/${found}`;
        matchedArchives.add(archiveRel);
      }
    }
    const migrationCommand =
      packageName !== null
        ? await buildPackageMigrationCommand(root, manifests, packageName, archiveRel)
        : archiveRel !== null
          ? `devkit preview add ${archiveRel} --confirm`
          : `rm -rf ${LEGACY_TRIAL_DIR_REL}`;
    addFinding(`trial:${packageName ?? entry}`, {
      kind: 'trial',
      packageName,
      location: `${LEGACY_TRIAL_DIR_REL}/${entry}`,
      detail:
        packageName !== null
          ? `legacy package trial for ${packageName} remains at ${LEGACY_TRIAL_DIR_REL}/${entry}`
          : `unreadable legacy package trial receipt remains at ${LEGACY_TRIAL_DIR_REL}/${entry}`,
      migrationCommand,
    });
  }
  for (const entry of entries) {
    const rel = `${LEGACY_TRIAL_DIR_REL}/${entry}`;
    if (!entry.endsWith('.tgz') || matchedArchives.has(rel)) continue;
    recordedAny = true;
    const valid = await isRegularConsumerFile(root, path.join(trialDir, entry));
    addFinding(`trial-archive:${entry}`, {
      kind: 'trial',
      packageName: null,
      location: rel,
      detail: `legacy trial archive remains at ${rel}`,
      migrationCommand: valid
        ? `devkit preview add ${rel} --confirm`
        : `rm -rf ${LEGACY_TRIAL_DIR_REL}`,
    });
  }
  if (!recordedAny) {
    addFinding('trial-dir', {
      kind: 'trial',
      packageName: null,
      location: LEGACY_TRIAL_DIR_REL,
      detail: `retired trial directory ${LEGACY_TRIAL_DIR_REL} remains on disk`,
      migrationCommand: `rm -rf ${LEGACY_TRIAL_DIR_REL}`,
    });
  }
}

async function scanDevkitMarkers(
  root: string,
  manifests: readonly DiscoveredConsumerManifest[],
  addFinding: AddFinding,
): Promise<void> {
  for (const dir of legacyCandidateDirs(root, manifests)) {
    const relPrefix = dir === root ? '' : `${relativePosix(root, dir)}/`;
    const hasBackup = (await lstatOrNull(path.join(dir, LEGACY_DEV_BACKUP_REL))) !== null;
    const tarballDir = path.join(dir, LEGACY_DEV_TARBALL_DIR_REL);
    const tarballStat = await lstatOrNull(tarballDir);
    const hasTarballDir = tarballStat !== null;
    const tarballRegularDir =
      tarballStat !== null && !tarballStat.isSymbolicLink() && tarballStat.isDirectory();
    if (hasBackup || hasTarballDir) {
      const read = tarballRegularDir ? await readdirSafely(tarballDir) : null;
      const tarballs = read?.ok
        ? read.entries.filter((entry) => LEGACY_DEV_TARBALL_NAME_RE.test(entry))
        : [];
      const latest = tarballs.at(-1);
      const archiveRel =
        latest && (await isRegularConsumerFile(root, path.join(tarballDir, latest)))
          ? `${relPrefix}${LEGACY_DEV_TARBALL_DIR_REL}/${latest}`
          : null;
      const location = hasBackup
        ? `${relPrefix}${LEGACY_DEV_BACKUP_REL}`
        : `${relPrefix}${LEGACY_DEV_TARBALL_DIR_REL}`;
      const isUnsafeTarballPath = hasTarballDir && !tarballRegularDir;
      addFinding(`dev-delivery:${relPrefix}`, {
        kind: 'dev-delivery',
        packageName: isUnsafeTarballPath && !hasBackup ? null : DEVKIT_PACKAGE_NAME,
        location,
        detail: isUnsafeTarballPath
          ? `retired temporary DevKit delivery path ${relPrefix}${LEGACY_DEV_TARBALL_DIR_REL} is not a regular directory`
          : `retired temporary DevKit delivery marker ${location} remains`,
        migrationCommand:
          isUnsafeTarballPath && !hasBackup
            ? `rm -f ${relPrefix}${LEGACY_DEV_TARBALL_DIR_REL}`
            : await buildPackageMigrationCommand(
                root,
                manifests,
                DEVKIT_PACKAGE_NAME,
                archiveRel,
              ),
      });
    }
    const oldPreviewFile = path.join(dir, LEGACY_DEVKIT_PREVIEW_RECEIPT_REL);
    if ((await lstatOrNull(oldPreviewFile)) !== null) {
      const raw = await readLegacyJsonOrNull(root, oldPreviewFile, 1_048_576);
      const parsed = LegacyDevkitPreviewSchema.safeParse(raw);
      let archiveRel: string | null = null;
      if (parsed.success && parsed.data.buildHash !== undefined) {
        const shortHash = parsed.data.buildHash.slice(0, PREVIEW_SHORT_HASH_LENGTH);
        const filename = `${DEVKIT_PREVIEW_TARBALL_DIR_REL}/${DEVKIT_PACKAGE_NAME}-preview-${shortHash}.tgz`;
        for (const base of dir === root ? [root] : [dir, root]) {
          const candidate = path.join(base, filename);
          if (await isRegularConsumerFile(root, candidate)) {
            archiveRel = relativePosix(root, candidate);
            break;
          }
        }
      }
      const location = `${relPrefix}${LEGACY_DEVKIT_PREVIEW_RECEIPT_REL}`;
      addFinding(`devkit-preview:${relPrefix}`, {
        kind: 'devkit-preview',
        packageName: DEVKIT_PACKAGE_NAME,
        location,
        detail: `retired DevKit preview receipt ${location} remains (current path is ${DEVKIT_PREVIEW_RECEIPT_REL})`,
        migrationCommand: await buildPackageMigrationCommand(
          root,
          manifests,
          DEVKIT_PACKAGE_NAME,
          archiveRel,
        ),
      });
    }
  }
}

async function scanManifests(
  root: string,
  manifests: readonly DiscoveredConsumerManifest[],
  hasUnifiedDevkitReceipt: boolean,
  addFinding: AddFinding,
): Promise<void> {
  for (const manifest of manifests) {
    if (manifest.raw === null) continue;
    for (const container of [
      inspectTrialCatalogContainer(manifest.raw, 'catalogs.devkit-trial'),
      inspectTrialCatalogContainer(
        isPlainRecord(manifest.raw) ? manifest.raw.workspaces : undefined,
        'workspaces.catalogs.devkit-trial',
      ),
    ]) {
      if (!container.present) continue;
      if (container.entries.length === 0) {
        addFinding(`trial-catalog-empty:${manifest.relative}:${container.label}`, {
          kind: 'trial',
          packageName: null,
          location: `${manifest.relative} (${container.label})`,
          detail: `${manifest.relative} keeps empty or invalid retired ${container.label}`,
          migrationCommand: `remove ${container.label} from ${manifest.relative}`,
        });
        continue;
      }
      for (const entry of container.entries) {
        const archiveRel =
          entry.spec !== null
            ? await resolveArchiveRel(root, manifest.file, entry.spec)
            : null;
        addFinding(`trial:${entry.name}`, {
          kind: 'trial',
          packageName: entry.name,
          location: `${manifest.relative} (${container.label}.${entry.name})`,
          detail: `${manifest.relative} keeps retired ${container.label} entry for ${entry.name}`,
          migrationCommand: await buildPackageMigrationCommand(
            root,
            manifests,
            entry.name,
            archiveRel,
          ),
        });
      }
    }
    for (const { section, name, spec } of extractAllManifestDependencySpecs(
      manifest.raw,
    )) {
      const isDirectKey = !name.includes(' > ') && isValidPackageName(name);
      const isRetirableEntry =
        isDirectKey &&
        (LEGACY_DEPENDENCY_SECTIONS.some((entry) => entry === section) ||
          section === 'overrides' ||
          section === 'resolutions');
      const targetName = name.includes(' > ') ? (name.split(' > ').at(-1) ?? name) : name;
      const manualRemove = `remove ${section}.${name} from ${manifest.relative}`;
      if (isLegacyTrialSpec(spec)) {
        addFinding(
          isRetirableEntry
            ? `trial:${targetName}`
            : `trial-selector:${manifest.relative}:${section}:${name}`,
          {
            kind: 'trial',
            packageName: isRetirableEntry ? name : null,
            location: `${manifest.relative} (${section}.${name})`,
            detail: `${manifest.relative} declares ${targetName} in ${section} as retired trial spec "${spec}"`,
            migrationCommand: isRetirableEntry
              ? await buildPackageMigrationCommand(
                  root,
                  manifests,
                  name,
                  await resolveArchiveRel(root, manifest.file, spec),
                )
              : manualRemove,
          },
        );
      } else if (isLegacyDevDeliverySpec(spec)) {
        addFinding(
          isRetirableEntry
            ? 'dev-delivery:'
            : `dev-delivery-selector:${manifest.relative}:${section}:${name}`,
          {
            kind: 'dev-delivery',
            packageName: isRetirableEntry ? DEVKIT_PACKAGE_NAME : null,
            location: `${manifest.relative} (${section}.${name})`,
            detail: `${manifest.relative} declares ${targetName} in ${section} as retired dev-delivery tarball "${spec}"`,
            migrationCommand: isRetirableEntry
              ? await buildPackageMigrationCommand(
                  root,
                  manifests,
                  DEVKIT_PACKAGE_NAME,
                  await resolveArchiveRel(root, manifest.file, spec),
                )
              : manualRemove,
          },
        );
      } else if (
        !hasUnifiedDevkitReceipt &&
        targetName === DEVKIT_PACKAGE_NAME &&
        isAnyPreviewArchiveSpec(spec, DEVKIT_PACKAGE_NAME)
      ) {
        addFinding(
          isRetirableEntry
            ? 'devkit-preview:'
            : `devkit-preview-selector:${manifest.relative}:${section}:${name}`,
          {
            kind: 'devkit-preview',
            packageName: isRetirableEntry ? DEVKIT_PACKAGE_NAME : null,
            location: `${manifest.relative} (${section}.${name})`,
            detail: `${manifest.relative} declares ${DEVKIT_PACKAGE_NAME} in ${section} as preview archive "${spec}" without ${DEVKIT_PREVIEW_RECEIPT_REL}`,
            migrationCommand: isRetirableEntry
              ? await buildPackageMigrationCommand(
                  root,
                  manifests,
                  DEVKIT_PACKAGE_NAME,
                  await resolveArchiveRel(root, manifest.file, spec),
                )
              : manualRemove,
          },
        );
      }
    }
  }
}

/**
 * Inspect a consumer checkout for retired tree-install forms (`.devkit/trials/`, `devkit-trial`
 * catalogs, `.devkit/dev-tarballs/`, `.devkit/dev-delivery-restore.json`, `.devkit/devkit-preview.json`,
 * and unreceipted `vendor/stitchdevkit` preview specs), returning a single migration command for each.
 */
export async function inspectLegacyConsumerForms(
  rootInput: string,
): Promise<LegacyConsumerFormFinding[]> {
  const root = path.resolve(rootInput);
  const findings: LegacyConsumerFormFinding[] = [];
  const seenKeys = new Set<string>();
  const addFinding: AddFinding = (key, finding) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(finding);
  };
  const { manifests } = await discoverConsumerManifests(root, { strict: false });
  const hasUnifiedDevkitReceipt =
    (await lstatOrNull(path.join(root, DEVKIT_PREVIEW_RECEIPT_REL))) !== null;
  await scanTrialDirectory(root, manifests, addFinding);
  await scanDevkitMarkers(root, manifests, addFinding);
  await scanManifests(root, manifests, hasUnifiedDevkitReceipt, addFinding);
  return findings;
}
