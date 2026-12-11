import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { absolutePath } from '../absolute-path.ts';
import { readBoundedRegularBytes, readBoundedRegularFile } from '../bounded-file.ts';
import { sha256Hex } from '../canonical-json.ts';
import { classifyForbiddenLocalDevSdkSpec } from '../consumer-dev-delivery-spec.ts';
import { updateManifestDependencySpec } from '../consumer-update/manifest-edit.ts';
import { assertConsumerPath } from '../consumer-update/paths.ts';
import type { DependencySection } from '../consumer-update/schemas.ts';
import { lstatOrNull } from '../fs-presence.ts';
import { Sha256HexSchema } from '../wire-primitives.ts';
import {
  DEV_SDK_CONSUMER_BACKUP_SCHEMA,
  type DevSdkConsumerBackup,
  type DevSdkConsumerBackupEntry,
  DevSdkConsumerBackupSchema,
  DevSdkPackageNameSchema,
  DevSdkRefusal,
  DevSdkVersionSchema,
  devSdkConsumerBackupPath,
  type RestoreDevSdkInConsumerResult,
  type UseDevSdkInConsumerInput,
  type UseDevSdkInConsumerResult,
} from './contract.ts';

const MANIFEST_MAX_BYTES = 1_048_576;
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;
const DEPENDENCY_SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveContainedManifest(
  consumerRoot: string,
  manifestFile: string,
): {
  readonly absolutePath: string;
  readonly relativePath: string;
} {
  const root = path.resolve(consumerRoot);
  const absolutePath = path.isAbsolute(manifestFile)
    ? path.resolve(manifestFile)
    : path.resolve(root, manifestFile);
  const relativePath = path.relative(root, absolutePath).replaceAll('\\', '/');
  if (
    relativePath.length === 0 ||
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    path.isAbsolute(relativePath)
  ) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `manifest "${manifestFile}" escapes consumerRoot "${root}"`,
    );
  }
  return { absolutePath, relativePath };
}

async function assertSafeConsumerPath(
  consumerRoot: string,
  filePath: string,
  field: string,
): Promise<void> {
  try {
    await assertConsumerPath(consumerRoot, filePath, field);
  } catch (cause) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `${field} "${filePath}" escapes consumerRoot "${consumerRoot}" or traverses a symlink`,
      { cause },
    );
  }
}

async function readManifestFile(manifestPath: string): Promise<{
  readonly text: string;
  readonly parsed: Record<string, unknown>;
}> {
  const info = await lstatOrNull(manifestPath);
  if (info === null || info.isSymbolicLink() || !info.isFile()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `manifest "${manifestPath}" is missing, symlinked, or not a regular file`,
    );
  }
  const text = await readBoundedRegularFile(manifestPath, MANIFEST_MAX_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new DevSdkRefusal(
      'dev-sdk-manifest-invalid',
      `manifest "${manifestPath}" is not valid JSON`,
      { cause },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new DevSdkRefusal(
      'dev-sdk-manifest-invalid',
      `manifest "${manifestPath}" root value must be a JSON object`,
    );
  }
  return { text, parsed };
}

function resolveTargetSectionAndPreviousSpec(
  manifest: Record<string, unknown>,
  manifestPath: string,
  packageName: string,
  explicitSection: DependencySection | undefined,
): { readonly section: DependencySection; readonly previousSpec: string | null } {
  if (explicitSection !== undefined) {
    const block = manifest[explicitSection];
    if (block !== undefined && !isPlainObject(block)) {
      throw new DevSdkRefusal(
        'dev-sdk-manifest-invalid',
        `manifest "${manifestPath}" section "${explicitSection}" is not an object`,
      );
    }
    const existing = isPlainObject(block) ? block[packageName] : undefined;
    return {
      section: explicitSection,
      previousSpec: typeof existing === 'string' ? existing : null,
    };
  }
  const found: Array<{ section: DependencySection; spec: string }> = [];
  for (const section of DEPENDENCY_SECTIONS) {
    const block = manifest[section];
    if (!isPlainObject(block)) continue;
    const spec = block[packageName];
    if (typeof spec === 'string') {
      found.push({ section, spec });
    }
  }
  if (found.length === 1 && found[0] !== undefined) {
    return { section: found[0].section, previousSpec: found[0].spec };
  }
  if (found.length === 0) {
    throw new DevSdkRefusal(
      'dev-sdk-manifest-invalid',
      `manifest "${manifestPath}" does not declare "${packageName}"; pass explicit section to add it`,
    );
  }
  throw new DevSdkRefusal(
    'dev-sdk-manifest-invalid',
    `manifest "${manifestPath}" declares "${packageName}" in multiple sections (${found.map((entry) => entry.section).join(', ')}); pass explicit section`,
  );
}

async function readExistingConsumerBackup(
  backupPath: string,
  expectedPackage: string,
): Promise<DevSdkConsumerBackup | null> {
  const info = await lstatOrNull(backupPath);
  if (info === null) return null;
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `consumer backup "${backupPath}" must be a regular non-symlink file`,
    );
  }
  const text = await readBoundedRegularFile(backupPath, MANIFEST_MAX_BYTES);
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(text);
  } catch (cause) {
    throw new DevSdkRefusal(
      'dev-sdk-manifest-invalid',
      `consumer backup "${backupPath}" is not valid JSON`,
      { cause },
    );
  }
  const parsed = DevSdkConsumerBackupSchema.safeParse(rawJson);
  if (!parsed.success || parsed.data.package !== expectedPackage) {
    throw new DevSdkRefusal(
      'dev-sdk-manifest-invalid',
      `consumer backup "${backupPath}" is invalid for package "${expectedPackage}"`,
    );
  }
  return parsed.data;
}

async function inspectDevkitBackupDir(
  consumerRoot: string,
  backupPath: string,
  requireExists: boolean,
): Promise<boolean> {
  const devkitDir = path.dirname(backupPath);
  const devkitInfo = await lstatOrNull(devkitDir);
  if (devkitInfo === null) {
    if (requireExists) {
      throw new DevSdkRefusal(
        'dev-sdk-restore-missing',
        `no active dev-sdk backup found at ${backupPath}`,
      );
    }
    return false;
  }
  if (devkitInfo.isSymbolicLink() || !devkitInfo.isDirectory()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `${devkitDir} must be a real directory (not a symlink or file)`,
    );
  }
  await assertSafeConsumerPath(consumerRoot, backupPath, 'consumer backup');
  return true;
}

function renderManifestSpecUpdate(
  manifestFile: { readonly text: string; readonly parsed: Record<string, unknown> },
  section: DependencySection,
  packageName: string,
  spec: string,
): string {
  const existingSection = manifestFile.parsed[section];
  const nextSection: Record<string, unknown> = isPlainObject(existingSection)
    ? { ...existingSection }
    : {};
  nextSection[packageName] = spec;
  const expected: Record<string, unknown> = {
    ...manifestFile.parsed,
    [section]: nextSection,
  };
  return updateManifestDependencySpec({
    text: manifestFile.text,
    section,
    name: packageName,
    spec,
    expected,
  });
}

const UseArgsSchema = z.object({
  packageName: DevSdkPackageNameSchema,
  devVersion: DevSdkVersionSchema,
  sdkContentHash: Sha256HexSchema,
  tarballSha256: Sha256HexSchema,
  tarballPath: absolutePath('must be absolute'),
});

/**
 * Point one or more consumer `package.json` manifests at a verified local dev-SDK tarball,
 * preserving the original pre-dev specs inside `.devkit/dev-sdk-restore-<slug>.json`.
 */
export async function useDevSdkInConsumer(
  input: UseDevSdkInConsumerInput,
): Promise<UseDevSdkInConsumerResult> {
  const root = path.resolve(input.consumerRoot);
  const argsCheck = UseArgsSchema.safeParse(input);
  if (!argsCheck.success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      argsCheck.error.issues[0]?.message ?? 'invalid useDevSdkInConsumer arguments',
    );
  }
  const tarballPath = path.resolve(input.tarballPath);
  const tarballInfo = await lstatOrNull(tarballPath);
  if (tarballInfo === null || tarballInfo.isSymbolicLink() || !tarballInfo.isFile()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `tarballPath "${tarballPath}" must be an existing regular non-symlink file`,
    );
  }
  const actualSha256 = sha256Hex(
    await readBoundedRegularBytes(tarballPath, TARBALL_MAX_BYTES),
  );
  if (actualSha256 !== input.tarballSha256) {
    throw new DevSdkRefusal(
      'dev-sdk-integrity-mismatch',
      `tarball "${tarballPath}" SHA-256 ${actualSha256} does not match expected ${input.tarballSha256}`,
    );
  }

  const rawManifests =
    input.manifestFiles && input.manifestFiles.length > 0
      ? input.manifestFiles
      : [path.join(root, 'package.json')];
  const uniqueTargets = new Map<
    string,
    { readonly absolutePath: string; readonly relativePath: string }
  >();
  for (const file of rawManifests) {
    const contained = resolveContainedManifest(root, file);
    if (!uniqueTargets.has(contained.absolutePath)) {
      uniqueTargets.set(contained.absolutePath, contained);
    }
  }
  const targets = [...uniqueTargets.values()];
  const backupPath = devSdkConsumerBackupPath(root, input.packageName);
  const devkitExists = await inspectDevkitBackupDir(root, backupPath, false);
  const existingBackup = devkitExists
    ? await readExistingConsumerBackup(backupPath, input.packageName)
    : null;
  const existingByRel = new Map(
    (existingBackup?.entries ?? []).map((entry) => [
      `${entry.manifestRelativePath}\0${entry.section}`,
      entry,
    ]),
  );

  const spec = `file:${tarballPath}`;
  const mergedEntries = new Map<string, DevSdkConsumerBackupEntry>(existingByRel);
  const pendingWrites: Array<{
    readonly absolutePath: string;
    readonly contents: string;
  }> = [];

  for (const target of targets) {
    await assertSafeConsumerPath(root, target.absolutePath, 'manifest');
    const manifestFile = await readManifestFile(target.absolutePath);
    const resolved = resolveTargetSectionAndPreviousSpec(
      manifestFile.parsed,
      target.absolutePath,
      input.packageName,
      input.section,
    );
    const key = `${target.relativePath}\0${resolved.section}`;
    if (!mergedEntries.has(key)) {
      if (
        resolved.previousSpec !== null &&
        classifyForbiddenLocalDevSdkSpec(resolved.previousSpec) !== null
      ) {
        throw new DevSdkRefusal(
          'dev-sdk-manifest-invalid',
          `manifest "${target.relativePath}" already pins "${input.packageName}" to forbidden local spec "${resolved.previousSpec}" without an active restore backup`,
        );
      }
      mergedEntries.set(key, {
        manifestRelativePath: target.relativePath,
        section: resolved.section,
        previousSpec: resolved.previousSpec,
      });
    }
    pendingWrites.push({
      absolutePath: target.absolutePath,
      contents: renderManifestSpecUpdate(
        manifestFile,
        resolved.section,
        input.packageName,
        spec,
      ),
    });
  }

  if (!devkitExists) {
    await mkdir(path.dirname(backupPath), { recursive: true });
    await assertSafeConsumerPath(root, backupPath, 'consumer backup');
  }
  const backupPayload = DevSdkConsumerBackupSchema.parse({
    schema: DEV_SDK_CONSUMER_BACKUP_SCHEMA,
    package: input.packageName,
    devVersion: input.devVersion,
    sdkContentHash: input.sdkContentHash,
    tarballPath,
    tarballSha256: input.tarballSha256,
    updatedAt: (input.now ? input.now() : new Date()).toISOString(),
    entries: [...mergedEntries.values()].sort((left, right) =>
      `${left.manifestRelativePath}\0${left.section}`.localeCompare(
        `${right.manifestRelativePath}\0${right.section}`,
      ),
    ),
  });
  await writeFileAtomic(backupPath, `${JSON.stringify(backupPayload, null, 2)}\n`, {
    mode: 0o600,
    durability: 'directory',
  });
  for (const pending of pendingWrites) {
    await writeFileAtomic(pending.absolutePath, pending.contents, {
      durability: 'directory',
    });
  }
  return {
    backupPath,
    updatedManifests: pendingWrites.map((pending) => pending.absolutePath),
    spec,
  };
}

/**
 * Restore all consumer manifests backed up for `packageName` in `.devkit/dev-sdk-restore-<slug>.json`,
 * preserving any unrelated live edits made during local development, then delete the backup file.
 */
export async function restoreDevSdkInConsumer(input: {
  readonly consumerRoot: string;
  readonly packageName: string;
}): Promise<RestoreDevSdkInConsumerResult> {
  const root = path.resolve(input.consumerRoot);
  if (!DevSdkPackageNameSchema.safeParse(input.packageName).success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `invalid packageName "${input.packageName}"`,
    );
  }
  const backupPath = devSdkConsumerBackupPath(root, input.packageName);
  await inspectDevkitBackupDir(root, backupPath, true);
  const backup = await readExistingConsumerBackup(backupPath, input.packageName);
  if (backup === null) {
    throw new DevSdkRefusal(
      'dev-sdk-restore-missing',
      `no active dev-sdk backup found at ${backupPath}`,
    );
  }

  /* Pass 1: validate every target manifest and stage all next contents before writing anything. */
  const pendingWrites: Array<{
    readonly absolutePath: string;
    readonly contents: string;
  }> = [];
  for (const entry of backup.entries) {
    const { absolutePath } = resolveContainedManifest(root, entry.manifestRelativePath);
    await assertSafeConsumerPath(root, absolutePath, 'manifest');
    const manifestFile = await readManifestFile(absolutePath);
    let nextContents: string;
    if (entry.previousSpec === null) {
      const manifestObj: Record<string, unknown> = { ...manifestFile.parsed };
      const sectionValue = manifestObj[entry.section];
      if (isPlainObject(sectionValue)) {
        const nextSection: Record<string, unknown> = { ...sectionValue };
        delete nextSection[input.packageName];
        if (Object.keys(nextSection).length === 0) {
          delete manifestObj[entry.section];
        } else {
          manifestObj[entry.section] = nextSection;
        }
      }
      nextContents = `${JSON.stringify(manifestObj, null, 2)}\n`;
    } else {
      nextContents = renderManifestSpecUpdate(
        manifestFile,
        entry.section,
        input.packageName,
        entry.previousSpec,
      );
    }
    pendingWrites.push({ absolutePath, contents: nextContents });
  }

  /* Pass 2: commit all validated manifest updates atomically, then remove the restore backup. */
  for (const pending of pendingWrites) {
    await writeFileAtomic(pending.absolutePath, pending.contents, {
      durability: 'directory',
    });
  }
  await unlink(backupPath);
  return {
    backupPath,
    restoredManifests: pendingWrites.map((pending) => pending.absolutePath),
  };
}
