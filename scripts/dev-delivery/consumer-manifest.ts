import { readFile } from 'node:fs/promises';
import { DEVKIT_PACKAGE_NAME } from 'stitchdevkit';
import { readTextOrNull } from 'stitchdevkit/fs';
import { writeFileAtomic } from 'stitchkit/files';
import { consumerDevTarballSpecForManifest } from '../../packages/sdk/src/consumer-dev-delivery-spec.ts';
import { assertConsumerPath } from '../../packages/sdk/src/consumer-update/paths.ts';
import type { DependencySection } from '../../packages/sdk/src/consumer-update/schemas.ts';

const DEPENDENCY_SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

const LOCKFILE_RELEVANT_FIELDS: readonly string[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
  'workspaces',
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function applyDevTarballSpecToManifest(
  parsed: Record<string, unknown>,
  spec: string,
): Record<string, unknown> {
  const existingSection = DEPENDENCY_SECTIONS.find((section) => {
    const group = parsed[section];
    return isPlainRecord(group) && DEVKIT_PACKAGE_NAME in group;
  });
  const targetSection: DependencySection = existingSection ?? 'devDependencies';
  const existingGroup = parsed[targetSection];
  const nextGroup = isPlainRecord(existingGroup) ? { ...existingGroup } : {};
  nextGroup[DEVKIT_PACKAGE_NAME] = spec;
  return { ...parsed, [targetSection]: nextGroup };
}

function findDevkitPin(
  parsed: Record<string, unknown>,
): { section: DependencySection; spec: unknown } | null {
  for (const section of DEPENDENCY_SECTIONS) {
    const group = parsed[section];
    if (isPlainRecord(group) && DEVKIT_PACKAGE_NAME in group) {
      return { section, spec: group[DEVKIT_PACKAGE_NAME] };
    }
  }
  return null;
}

function lockfileFieldsEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  return LOCKFILE_RELEVANT_FIELDS.every(
    (field) =>
      JSON.stringify(left[field] ?? null) === JSON.stringify(right[field] ?? null),
  );
}

/**
 * Restore a consumer manifest without clobbering unrelated edits (such as script changes) made
 * while the temporary dev tarball was active. Untouched manifests are restored byte-for-byte from
 * the backup; edited manifests revert only the `stitchdevkit` pin to its backed-up specifier.
 */
export async function restoreManifestPreservingEdits(input: {
  consumerRoot: string;
  manifestFile: string;
  backupContent: string;
  buildHash: string;
}): Promise<{ dependenciesUnchanged: boolean }> {
  const backupParsed: unknown = JSON.parse(input.backupContent);
  if (!isPlainRecord(backupParsed)) {
    await writeFileAtomic(input.manifestFile, input.backupContent);
    return { dependenciesUnchanged: true };
  }
  const expectedSpec = consumerDevTarballSpecForManifest(
    input.consumerRoot,
    input.manifestFile,
    input.buildHash,
  );
  const expectedDelivered = `${JSON.stringify(
    applyDevTarballSpecToManifest(backupParsed, expectedSpec),
    null,
    2,
  )}\n`;
  const liveContent = await readTextOrNull(input.manifestFile);
  if (liveContent === null || liveContent === expectedDelivered) {
    await writeFileAtomic(input.manifestFile, input.backupContent);
    return { dependenciesUnchanged: true };
  }
  const liveParsed: unknown = JSON.parse(liveContent);
  if (!isPlainRecord(liveParsed)) {
    await writeFileAtomic(input.manifestFile, input.backupContent);
    return { dependenciesUnchanged: true };
  }
  const nextManifest: Record<string, unknown> = { ...liveParsed };
  const backupPin = findDevkitPin(backupParsed);
  for (const section of DEPENDENCY_SECTIONS) {
    const group = nextManifest[section];
    if (!isPlainRecord(group) || !(DEVKIT_PACKAGE_NAME in group)) continue;
    const copy = { ...group };
    delete copy[DEVKIT_PACKAGE_NAME];
    if (
      Object.keys(copy).length === 0 &&
      backupPin === null &&
      !(section in backupParsed)
    ) {
      delete nextManifest[section];
    } else {
      nextManifest[section] = copy;
    }
  }
  if (backupPin !== null) {
    const targetGroup = nextManifest[backupPin.section];
    const nextGroup = isPlainRecord(targetGroup) ? { ...targetGroup } : {};
    nextGroup[DEVKIT_PACKAGE_NAME] = backupPin.spec;
    nextManifest[backupPin.section] = nextGroup;
  }
  await writeFileAtomic(input.manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
  return { dependenciesUnchanged: lockfileFieldsEqual(nextManifest, backupParsed) };
}

export async function rewriteManifestForDevTarball(input: {
  consumerRoot: string;
  manifestFile: string;
  spec: string;
}): Promise<void> {
  await assertConsumerPath(input.consumerRoot, input.manifestFile, 'package manifest');
  const parsed: unknown = JSON.parse(await readFile(input.manifestFile, 'utf8'));
  if (!isPlainRecord(parsed)) {
    throw new Error(`dev-delivery-consumer-invalid-manifest: ${input.manifestFile}`);
  }
  const nextManifest = applyDevTarballSpecToManifest(parsed, input.spec);
  await writeFileAtomic(input.manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
}
