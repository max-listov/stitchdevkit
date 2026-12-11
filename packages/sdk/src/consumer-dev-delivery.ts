import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from './bounded-file.ts';
import {
  type ActiveConsumerDevDelivery,
  CONSUMER_DEV_BACKUP_REL,
  CONSUMER_DEV_BACKUP_SCHEMA,
  CONSUMER_DEV_SHORT_HASH_LENGTH,
  CONSUMER_DEV_TARBALL_DIR_REL,
  ConsumerDevBackupSchema,
  type ConsumerDevDeliveryContext,
  type ConsumerDevDeliveryInspection,
  classifyForbiddenLocalDevSdkSpec,
  consumerDevTarballRelativePath,
  extractAllManifestDependencySpecs,
  extractDevkitManifestSpecs,
  isDevDeliveryTarballSpec,
  parseConsumerDevTarballSpec,
} from './consumer-dev-delivery-spec.ts';
import { workspaceManifestFiles } from './consumer-install-roots.ts';
import { PackageSectionsSchema } from './consumer-update/schemas.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

const DEV_BACKUP_MAX_BYTES = 64 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 1_048_576;
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;
const SRI_ALGORITHM_RE = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+=*$/u;

const InstalledPackageIdentitySchema = z.object({
  name: z.string(),
  version: z.string(),
});

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function relativePosix(root: string, target: string): string {
  return path.relative(root, target).replaceAll('\\', '/') || '.';
}

function isInsideDirectory(parentReal: string, candidateReal: string): boolean {
  const relative = path.relative(parentReal, candidateReal);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Verify that a regular tarball file on disk matches the SRI hash recorded in `bun.lock`. */
export async function verifyDevTarballFileSri(
  tarballAbsolutePath: string,
  expectedSri: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const algMatch = SRI_ALGORITHM_RE.exec(expectedSri);
  const algorithm = algMatch?.[1];
  if (!algorithm) {
    return { ok: false, reason: `invalid SRI integrity "${expectedSri}"` };
  }
  const info = await lstatOrNull(tarballAbsolutePath);
  if (info === null || info.isSymbolicLink() || !info.isFile()) {
    return {
      ok: false,
      reason: `dev-delivery tarball ${tarballAbsolutePath} is missing or not a regular file`,
    };
  }
  if (info.size > TARBALL_MAX_BYTES) {
    return {
      ok: false,
      reason: `dev-delivery tarball ${tarballAbsolutePath} exceeds size limit`,
    };
  }
  const bytes = await readFile(tarballAbsolutePath);
  const actual = `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`;
  if (actual !== expectedSri) {
    return {
      ok: false,
      reason: `dev-delivery tarball integrity ${actual} does not match lockfile ${expectedSri}`,
    };
  }
  return { ok: true };
}

async function verifyInstalledDevModuleAtBoundary(
  boundaryRoot: string,
  expectedVersion: string,
): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(boundaryRoot);
  } catch (cause) {
    return `cannot canonicalize consumer root ${boundaryRoot} (${formatError(cause)})`;
  }
  const candidate = path.join(boundaryRoot, 'node_modules', DEVKIT_PACKAGE_NAME);
  try {
    await lstat(candidate);
  } catch (cause) {
    if (isMissing(cause)) {
      return `node_modules/${DEVKIT_PACKAGE_NAME} is missing for active dev-delivery build`;
    }
    return `cannot inspect node_modules/${DEVKIT_PACKAGE_NAME} (${formatError(cause)})`;
  }
  let resolvedModule: string;
  try {
    resolvedModule = await realpath(candidate);
  } catch (cause) {
    return `node_modules/${DEVKIT_PACKAGE_NAME} is broken (${formatError(cause)})`;
  }
  if (!isInsideDirectory(realRoot, resolvedModule)) {
    return `node_modules/${DEVKIT_PACKAGE_NAME} resolves outside ${boundaryRoot}`;
  }
  const manifestPath = path.join(resolvedModule, 'package.json');
  let raw: string;
  try {
    raw = await readBoundedRegularFile(manifestPath, MANIFEST_MAX_BYTES);
  } catch (cause) {
    return `installed ${DEVKIT_PACKAGE_NAME} package.json cannot be read (${formatError(cause)})`;
  }
  let rawJson: unknown = null;
  try {
    rawJson = JSON.parse(raw);
  } catch {
    // tolerates: malformed installed package.json is rejected immediately by InstalledPackageIdentitySchema.
  }
  const parsed = InstalledPackageIdentitySchema.safeParse(rawJson);
  if (!parsed.success) {
    return `installed ${DEVKIT_PACKAGE_NAME} package.json is invalid`;
  }
  if (
    parsed.data.name !== DEVKIT_PACKAGE_NAME ||
    parsed.data.version !== expectedVersion
  ) {
    return `installed ${DEVKIT_PACKAGE_NAME} is ${parsed.data.name}@${parsed.data.version}, expected dev-delivery version ${DEVKIT_PACKAGE_NAME}@${expectedVersion}`;
  }
  return null;
}

/**
 * Verify whether a single boundary (`rootInput`) has an intact, active consumer dev-delivery build.
 *
 * Returns `inactive` ONLY when `.devkit/dev-delivery-restore.json` is absent. Whenever the backup
 * file exists, every invariant is verified fail-closed: schema, exact npm semver in the backed-up
 * `package.json`, exact matching `file:.devkit/dev-tarballs/stitchdevkit-dev-<12hex>.tgz` spec in
 * live `package.json`, regular tarball file on disk, and matching `node_modules/stitchdevkit`.
 */
export async function inspectConsumerDevDelivery(
  rootInput: string,
): Promise<ConsumerDevDeliveryInspection> {
  const root = path.resolve(rootInput);
  const backupPath = path.join(root, CONSUMER_DEV_BACKUP_REL);
  let backupText: string | null;
  try {
    backupText = await readBoundedRegularFileOrNull(backupPath, DEV_BACKUP_MAX_BYTES);
  } catch (cause) {
    return {
      status: 'invalid',
      reason: `${CONSUMER_DEV_BACKUP_REL} cannot be read (${formatError(cause)})`,
    };
  }
  if (backupText === null) return { status: 'inactive' };

  let rawBackup: unknown;
  try {
    rawBackup = JSON.parse(backupText);
  } catch (cause) {
    return {
      status: 'invalid',
      reason: `${CONSUMER_DEV_BACKUP_REL} is not valid JSON (${formatError(cause)})`,
    };
  }
  const parsedBackup = ConsumerDevBackupSchema.safeParse(rawBackup);
  if (!parsedBackup.success) {
    return {
      status: 'invalid',
      reason: `${CONSUMER_DEV_BACKUP_REL} fails ${CONSUMER_DEV_BACKUP_SCHEMA} validation (${parsedBackup.error.issues[0]?.message ?? 'invalid schema'})`,
    };
  }
  const backup = parsedBackup.data;

  let backedUpSections: z.infer<typeof PackageSectionsSchema>;
  try {
    backedUpSections = PackageSectionsSchema.parse(JSON.parse(backup.packageJson));
  } catch (cause) {
    return {
      status: 'invalid',
      reason: `${CONSUMER_DEV_BACKUP_REL} backed-up package.json cannot be parsed (${formatError(cause)})`,
    };
  }
  const backedUpSpecs = extractDevkitManifestSpecs(backedUpSections);
  const backedUpVersion = backedUpSpecs[0]?.spec;
  if (
    backedUpSpecs.length !== 1 ||
    !backedUpVersion ||
    !SemanticVersionSchema.safeParse(backedUpVersion).success
  ) {
    return {
      status: 'invalid',
      reason: `${CONSUMER_DEV_BACKUP_REL} backed-up package.json must pin an exact npm semantic version of ${DEVKIT_PACKAGE_NAME}`,
    };
  }

  const rootManifestFile = path.join(root, 'package.json');
  let liveManifestText: string;
  try {
    liveManifestText = await readBoundedRegularFile(rootManifestFile, MANIFEST_MAX_BYTES);
  } catch (cause) {
    return {
      status: 'invalid',
      reason: `package.json cannot be read while ${CONSUMER_DEV_BACKUP_REL} is present (${formatError(cause)})`,
    };
  }
  let liveSections: z.infer<typeof PackageSectionsSchema>;
  try {
    liveSections = PackageSectionsSchema.parse(JSON.parse(liveManifestText));
  } catch (cause) {
    return {
      status: 'invalid',
      reason: `package.json cannot be parsed while ${CONSUMER_DEV_BACKUP_REL} is present (${formatError(cause)})`,
    };
  }
  const liveSpecs = extractDevkitManifestSpecs(liveSections);
  const liveSpec = liveSpecs[0]?.spec ?? '';
  if (liveSpecs.length !== 1) {
    return {
      status: 'invalid',
      reason: `package.json declares ${DEVKIT_PACKAGE_NAME} in ${liveSpecs.length} section(s) while ${CONSUMER_DEV_BACKUP_REL} is present`,
    };
  }
  const parsedSpec = parseConsumerDevTarballSpec({
    baseRoot: root,
    manifestFile: rootManifestFile,
    spec: liveSpec,
  });
  const shortHash = backup.buildHash.slice(0, CONSUMER_DEV_SHORT_HASH_LENGTH);
  if (parsedSpec === null) {
    return {
      status: 'invalid',
      reason: `package.json declares ${DEVKIT_PACKAGE_NAME} as "${liveSpec}", expected active dev-delivery tarball "file:${consumerDevTarballRelativePath(backup.buildHash)}"`,
    };
  }
  if (parsedSpec.shortHash !== shortHash) {
    return {
      status: 'invalid',
      reason: `${CONSUMER_DEV_BACKUP_REL} buildHash (${shortHash}) does not match package.json dev-delivery tarball (${parsedSpec.shortHash})`,
    };
  }

  const tarballStat = await lstatOrNull(parsedSpec.tarballAbsolutePath);
  if (tarballStat === null || tarballStat.isSymbolicLink() || !tarballStat.isFile()) {
    return {
      status: 'invalid',
      reason: `active dev-delivery tarball ${parsedSpec.tarballRelativePath} is missing or not a regular file`,
    };
  }

  const moduleError = await verifyInstalledDevModuleAtBoundary(root, backup.version);
  if (moduleError !== null) {
    return { status: 'invalid', reason: moduleError };
  }

  return {
    status: 'active',
    devDelivery: {
      schema: backup.schema,
      boundaryRoot: root,
      buildHash: backup.buildHash,
      shortHash,
      version: backup.version,
      backedUpVersion,
      tarballRelativePath: parsedSpec.tarballRelativePath,
      tarballAbsolutePath: parsedSpec.tarballAbsolutePath,
      installedAt: backup.installedAt,
    },
  };
}

/**
 * Resolve active dev-delivery state across the consumer root and any standalone child boundaries
 * (such as `scripts/release`) carrying their own `.devkit/dev-delivery-restore.json`.
 */
export async function resolveConsumerDevDeliveryContext(input: {
  readonly root: string;
  readonly manifestFiles: readonly string[];
}): Promise<ConsumerDevDeliveryContext> {
  const root = path.resolve(input.root);
  const rootInspection = await inspectConsumerDevDelivery(root);
  if (rootInspection.status === 'invalid') return rootInspection;

  const extraDirs = [
    ...new Set(
      input.manifestFiles
        .map((file) => path.dirname(path.resolve(file)))
        .filter((dir) => dir !== root),
    ),
  ].sort();

  if (rootInspection.status === 'inactive') {
    for (const dir of extraDirs) {
      if ((await lstatOrNull(path.join(dir, CONSUMER_DEV_BACKUP_REL))) !== null) {
        return {
          status: 'invalid',
          reason: `${relativePosix(root, path.join(dir, CONSUMER_DEV_BACKUP_REL))} is present while root ${CONSUMER_DEV_BACKUP_REL} is absent`,
        };
      }
    }
    return { status: 'inactive' };
  }

  const rootDelivery = rootInspection.devDelivery;
  const boundaryDevDeliveries = new Map<string, ActiveConsumerDevDelivery>([
    [root, rootDelivery],
  ]);

  for (const dir of extraDirs) {
    if ((await lstatOrNull(path.join(dir, CONSUMER_DEV_BACKUP_REL))) === null) continue;
    const childInspection = await inspectConsumerDevDelivery(dir);
    if (childInspection.status !== 'active') {
      return {
        status: 'invalid',
        reason:
          childInspection.status === 'invalid'
            ? `${relativePosix(root, dir)}: ${childInspection.reason}`
            : `${relativePosix(root, dir)} dev-delivery backup disappeared during inspection`,
      };
    }
    const child = childInspection.devDelivery;
    if (
      child.buildHash !== rootDelivery.buildHash ||
      child.version !== rootDelivery.version
    ) {
      return {
        status: 'invalid',
        reason: `dev-delivery mismatch between root (${rootDelivery.version}/${rootDelivery.shortHash}) and ${relativePosix(root, dir)} (${child.version}/${child.shortHash})`,
      };
    }
    boundaryDevDeliveries.set(dir, child);
  }

  return {
    status: 'active',
    rootDevDelivery: rootDelivery,
    boundaryDevDeliveries,
  };
}

const DEV_SDK_RESTORE_FILENAME_RE = /^dev-sdk-restore-[a-z0-9][a-z0-9._-]*\.json$/u;

async function assertNoDevSdkRestoreBackups(
  root: string,
  directory: string,
): Promise<void> {
  const devkitDir = path.join(directory, '.devkit');
  const entries = await readdirOrEmpty(devkitDir);
  for (const name of [...entries].sort()) {
    if (DEV_SDK_RESTORE_FILENAME_RE.test(name)) {
      const markerPath = path.join(devkitDir, name);
      throw new Error(
        `release-dev-delivery-refused: ${relativePosix(root, markerPath)} is present; restore dev-sdk dependencies before running release checks, bundling, or deploying`,
      );
    }
  }
}

/**
 * Fail-closed guard for release checks, candidate preparation, bundling, and deployment.
 * Refuses whenever a consumer checkout carries `.devkit/dev-delivery-restore.json`,
 * `.devkit/dev-tarballs/`, `.devkit/dev-sdk-restore-*.json`, or any manifest dependency
 * referencing a dev-delivery tarball, local `dev-sdk` cache path, `-dev.s<12hex>.tgz` tarball,
 * or absolute/home-relative `file:` path.
 */
export async function assertNoConsumerDevDeliveryForRelease(
  projectRootInput: string,
): Promise<void> {
  const root = path.resolve(projectRootInput);
  for (const marker of [CONSUMER_DEV_BACKUP_REL, CONSUMER_DEV_TARBALL_DIR_REL]) {
    if ((await lstatOrNull(path.join(root, marker))) !== null) {
      throw new Error(
        `release-dev-delivery-refused: ${marker} is present in ${root}; run dev:restore before running release checks, bundling, or deploying`,
      );
    }
  }
  await assertNoDevSdkRestoreBackups(root, root);
  const candidateFiles = new Set<string>([
    path.join(root, 'package.json'),
    path.join(root, 'scripts/release/package.json'),
    path.join(root, 'scripts/releases/package.json'),
  ]);
  try {
    for (const file of await workspaceManifestFiles(root)) {
      candidateFiles.add(file);
    }
  } catch {
    // tolerates: minimal or non-workspace repositories without parseable root package.json still check direct manifests above.
  }

  for (const manifestFile of [...candidateFiles].sort()) {
    const dir = path.dirname(manifestFile);
    if (dir !== root) {
      for (const marker of [CONSUMER_DEV_BACKUP_REL, CONSUMER_DEV_TARBALL_DIR_REL]) {
        if ((await lstatOrNull(path.join(dir, marker))) !== null) {
          throw new Error(
            `release-dev-delivery-refused: ${relativePosix(root, path.join(dir, marker))} is present; run dev:restore before running release checks, bundling, or deploying`,
          );
        }
      }
      await assertNoDevSdkRestoreBackups(root, dir);
    }
    let text: string | null;
    try {
      text = await readBoundedRegularFileOrNull(manifestFile, MANIFEST_MAX_BYTES);
    } catch {
      // tolerates: unreadable or non-regular manifest is judged by its own manifest validator.
      continue;
    }
    if (text === null) continue;
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      // tolerates: non-JSON manifest is judged by its own manifest validator.
      continue;
    }
    const parsedSections = PackageSectionsSchema.safeParse(rawJson);
    if (parsedSections.success) {
      for (const { spec } of extractDevkitManifestSpecs(parsedSections.data)) {
        if (isDevDeliveryTarballSpec(spec)) {
          throw new Error(
            `release-dev-delivery-refused: ${relativePosix(root, manifestFile)} declares ${DEVKIT_PACKAGE_NAME} as temporary dev-delivery tarball "${spec}"; run dev:restore before running release checks, bundling, or deploying`,
          );
        }
      }
    }
    for (const { section, name, spec } of extractAllManifestDependencySpecs(rawJson)) {
      const reason = classifyForbiddenLocalDevSdkSpec(spec);
      if (reason !== null) {
        throw new Error(
          `release-dev-delivery-refused: ${relativePosix(root, manifestFile)} declares "${name}" in ${section} as "${spec}" (${reason}); restore a published or vendored release version before running release checks, bundling, or deploying`,
        );
      }
    }
  }
}
