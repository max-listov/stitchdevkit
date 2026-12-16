import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { assertConsumerPath } from '../consumer-update/paths.ts';
import type { DependencySection } from '../consumer-update/schemas.ts';
import { readTextOrNull } from '../fs-presence.ts';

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

/** The manifest with `name` pointed at `spec`, in the section that declares it, else in `devDependencies`. */
function withTrialSpec(
  parsed: Record<string, unknown>,
  name: string,
  spec: string,
): Record<string, unknown> {
  const existingSection = DEPENDENCY_SECTIONS.find((section) => {
    const group = parsed[section];
    return isPlainRecord(group) && name in group;
  });
  const targetSection: DependencySection = existingSection ?? 'devDependencies';
  const existingGroup = parsed[targetSection];
  const nextGroup = isPlainRecord(existingGroup) ? { ...existingGroup } : {};
  nextGroup[name] = spec;
  return { ...parsed, [targetSection]: nextGroup };
}

function findPin(
  parsed: Record<string, unknown>,
  name: string,
): { section: DependencySection; spec: unknown } | null {
  for (const section of DEPENDENCY_SECTIONS) {
    const group = parsed[section];
    if (isPlainRecord(group) && name in group) return { section, spec: group[name] };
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

/** Point `name` in the consumer manifest `manifestFile` at the trial archive `spec`. */
export async function rewriteManifestForTrial(input: {
  consumerRoot: string;
  manifestFile: string;
  name: string;
  spec: string;
}): Promise<void> {
  await assertConsumerPath(input.consumerRoot, input.manifestFile, 'package manifest');
  const parsed: unknown = JSON.parse(await readFile(input.manifestFile, 'utf8'));
  if (!isPlainRecord(parsed)) {
    throw new Error(`consumer-trial-invalid-manifest: ${input.manifestFile}`);
  }
  await writeFileAtomic(
    input.manifestFile,
    `${JSON.stringify(withTrialSpec(parsed, input.name, input.spec), null, 2)}\n`,
  );
}

/**
 * Restore a consumer manifest without clobbering unrelated edits (such as script changes) made
 * while the trial was active. A manifest the trial alone changed gets its original bytes back; an
 * edited one has only the pin of `name` returned to its original specifier.
 */
export async function restoreManifestPreservingEdits(input: {
  manifestFile: string;
  backupContent: string;
  name: string;
  /** The spec the trial wrote into this manifest. */
  trialSpec: string;
}): Promise<{ dependenciesUnchanged: boolean }> {
  const backupParsed: unknown = JSON.parse(input.backupContent);
  if (!isPlainRecord(backupParsed)) {
    await writeFileAtomic(input.manifestFile, input.backupContent);
    return { dependenciesUnchanged: true };
  }
  const expectedDelivered = `${JSON.stringify(
    withTrialSpec(backupParsed, input.name, input.trialSpec),
    null,
    2,
  )}\n`;
  const liveContent = await readTextOrNull(input.manifestFile);
  /* A manifest the trial did not rewrite, or that holds its original bytes again, stays as it is. */
  if (liveContent === input.backupContent) return { dependenciesUnchanged: true };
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
  const backupPin = findPin(backupParsed, input.name);
  for (const section of DEPENDENCY_SECTIONS) {
    const group = nextManifest[section];
    if (!isPlainRecord(group) || !(input.name in group)) continue;
    const copy = { ...group };
    delete copy[input.name];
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
    nextGroup[input.name] = backupPin.spec;
    nextManifest[backupPin.section] = nextGroup;
  }
  await writeFileAtomic(input.manifestFile, `${JSON.stringify(nextManifest, null, 2)}\n`);
  return { dependenciesUnchanged: lockfileFieldsEqual(nextManifest, backupParsed) };
}
