import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { parsePassport } from '../../quality/src/passport.ts';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';
import { materialisedPolicyDirectory } from '../../quality/src/policy-config.ts';
import {
  type PolicyDeclaration,
  policyFromDeclaration,
  readPolicyDeclaration,
  ruleCoverageProblems,
} from '../../quality/src/policy-declaration.ts';
import { materialisePolicy, templateNames } from '../../quality/src/policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from '../../quality/src/policy-restricted-imports.ts';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { fileSha256 } from '../file-sha256.ts';
import { lstatOrNull, readdirOrEmpty, statOrNull } from '../fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import { devkitPackageRoot } from '../package-root.ts';
import {
  type ConsumerMechanicalMigration,
  ConsumerMechanicalMigrationSchema,
} from './mechanical-migrations-schema.ts';
import { assertConsumerPath } from './paths.ts';

const MAX_MIGRATION_FILE_BYTES = 1_048_576;
const DEFAULT_PLUGIN_DIRECTORY = '.devkit/plugins';

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).replaceAll('\\', '/');
}

function recordMigration(
  entry: ConsumerMechanicalMigration,
): ConsumerMechanicalMigration {
  return ConsumerMechanicalMigrationSchema.parse(entry);
}

async function resolveQualityPackageRoot(
  consumerRoot: string,
  explicit?: string,
): Promise<string | null> {
  if (explicit !== undefined) {
    return (await statOrNull(path.join(explicit, 'plugins')))?.isDirectory()
      ? explicit
      : null;
  }
  const installed = path.join(
    consumerRoot,
    'node_modules',
    DEVKIT_PACKAGE_NAME,
    'quality',
  );
  if ((await statOrNull(path.join(installed, 'plugins')))?.isDirectory()) {
    return installed;
  }
  const bundled = path.join(devkitPackageRoot, 'quality');
  if ((await statOrNull(path.join(bundled, 'plugins')))?.isDirectory()) {
    return bundled;
  }
  return null;
}

export async function resolveQualityPluginDirectory(
  consumerRoot: string,
): Promise<{ dir: string; relativeDir: string; hasBiome: boolean; exists: boolean }> {
  const biomePath = path.join(consumerRoot, 'biome.json');
  const hasBiome = (await statOrNull(biomePath))?.isFile() === true;
  const relDir = hasBiome
    ? materialisedPolicyDirectory(biomePath)
    : DEFAULT_PLUGIN_DIRECTORY;
  const dir = path.resolve(consumerRoot, relDir);
  const exists = (await statOrNull(dir))?.isDirectory() === true;
  return {
    dir,
    relativeDir: toPosixRelative(consumerRoot, dir),
    hasBiome,
    exists,
  };
}

export interface QualityPluginDirectorySnapshot {
  readonly dir: string;
  readonly relativeDir: string;
  readonly hashes: ReadonlyMap<string, string>;
}

/** Snapshot hashes of materialised `.grit` and `restricted-imports.json` files in a consumer. */
export async function snapshotQualityPluginDirectory(
  consumerRoot: string,
): Promise<QualityPluginDirectorySnapshot> {
  const resolved = await resolveQualityPluginDirectory(consumerRoot);
  const hashes = new Map<string, string>();
  const entries = await readdirOrEmpty(resolved.dir);
  for (const name of entries.sort()) {
    if (!name.endsWith('.grit') && name !== RESTRICTED_IMPORTS_FILE) continue;
    const full = path.join(resolved.dir, name);
    const info = await lstatOrNull(full);
    if (info?.isFile()) hashes.set(name, await fileSha256(full));
  }
  return { dir: resolved.dir, relativeDir: resolved.relativeDir, hashes };
}

/** Build a `rerender-quality-plugins` migration record if a command mutated any plugin files. */
export async function diffQualityPluginSnapshot(
  consumerRoot: string,
  before: QualityPluginDirectorySnapshot,
): Promise<ConsumerMechanicalMigration | null> {
  const after = await snapshotQualityPluginDirectory(consumerRoot);
  const names = [...new Set([...before.hashes.keys(), ...after.hashes.keys()])].sort();
  const mutated = names
    .filter((name) => before.hashes.get(name) !== after.hashes.get(name))
    .map((name) => `${after.relativeDir}/${name}`);
  if (mutated.length === 0) return null;
  return recordMigration({
    id: 'rerender-quality-plugins',
    status: 'applied',
    files: mutated,
    detail: `re-rendered ${mutated.length} quality policy file(s) in ${after.relativeDir}`,
  });
}

async function resolvePolicyDeclaration(
  consumerRoot: string,
  overridePassportText?: string,
): Promise<PolicyDeclaration> {
  if (overridePassportText === undefined) {
    return readPolicyDeclaration(consumerRoot);
  }
  const parsed = parsePassport({ text: overridePassportText, root: consumerRoot });
  const policy = policyFromDeclaration(parsed);
  if (policy === null) {
    throw new Error(
      `${consumerRoot} declares no repository policy. Declare rules.biomeProfile (and rules.boundaries, when the project has them) in ${PASSPORT_FILE}.`,
    );
  }
  return policy;
}

export async function rerenderQualityPlugins(input: {
  consumerRoot: string;
  mode: 'dry-run' | 'apply';
  qualityPackageRoot?: string | undefined;
  overridePassportText?: string | undefined;
  runQualityPlugins?: ((relativeDirectory: string) => Promise<void>) | undefined;
}): Promise<ConsumerMechanicalMigration | null> {
  const { consumerRoot, mode } = input;
  const resolvedDir = await resolveQualityPluginDirectory(consumerRoot);
  const { dir: pluginDir, relativeDir: normalizedRelDir, hasBiome, exists } = resolvedDir;
  const passportExists =
    (await statOrNull(path.join(consumerRoot, PASSPORT_FILE)))?.isFile() === true;

  if (!exists && !hasBiome) return null;
  if (!passportExists) return null;
  if (!exists) {
    const biomeRaw = await readBoundedRegularFileOrNull(
      path.join(consumerRoot, 'biome.json'),
      MAX_MIGRATION_FILE_BYTES,
    );
    if (
      biomeRaw === null ||
      (!biomeRaw.includes('.grit') && !biomeRaw.includes(RESTRICTED_IMPORTS_FILE))
    ) {
      return null;
    }
  }

  let declaration: PolicyDeclaration;
  try {
    declaration = await resolvePolicyDeclaration(
      consumerRoot,
      input.overridePassportText,
    );
  } catch (error) {
    // tolerates: repository without valid quality policy rules is warned, never corrupted.
    if (!exists) return null;
    return recordMigration({
      id: 'rerender-quality-plugins',
      status: 'warning',
      files: [PASSPORT_FILE],
      detail: `skipped quality plugin re-render: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  const qualityRoot = await resolveQualityPackageRoot(
    consumerRoot,
    input.qualityPackageRoot,
  );
  if (qualityRoot === null) {
    return recordMigration({
      id: 'rerender-quality-plugins',
      status: 'warning',
      files: [normalizedRelDir],
      detail: `skipped quality plugin re-render: quality plugin templates are unavailable (install ${DEVKIT_PACKAGE_NAME} in node_modules first)`,
    });
  }
  const coverage = ruleCoverageProblems(declaration, templateNames(qualityRoot));
  if (coverage.length > 0) {
    return recordMigration({
      id: 'rerender-quality-plugins',
      status: 'warning',
      files: [PASSPORT_FILE],
      detail: `skipped quality plugin re-render: ${coverage.length} undeclared quality rule(s) in ${PASSPORT_FILE}`,
    });
  }

  const expected = materialisePolicy({ declaration, packageRoot: qualityRoot });
  expected.set(RESTRICTED_IMPORTS_FILE, renderRestrictedImports(declaration));

  const changed: string[] = [];
  const stale: string[] = [];
  const existingEntries = exists ? await readdir(pluginDir) : [];
  for (const entry of existingEntries) {
    if (entry.endsWith('.grit') && !expected.has(entry)) stale.push(entry);
  }
  for (const [name, content] of expected) {
    const actual = await readBoundedRegularFileOrNull(
      path.join(pluginDir, name),
      MAX_MIGRATION_FILE_BYTES,
    );
    if (actual !== content) changed.push(name);
  }

  if (changed.length === 0 && stale.length === 0) return null;

  if (mode === 'dry-run') {
    const plannedFiles = [...new Set([...changed, ...stale])]
      .sort()
      .map((name) => `${normalizedRelDir}/${name}`);
    return recordMigration({
      id: 'rerender-quality-plugins',
      status: 'planned',
      files: plannedFiles,
      detail: `re-render ${changed.length} quality policy file(s)${stale.length > 0 ? ` and remove ${stale.length} stale plugin copy(s)` : ''} in ${normalizedRelDir}`,
    });
  }

  if (input.runQualityPlugins !== undefined) {
    const before = await snapshotQualityPluginDirectory(consumerRoot);
    await input.runQualityPlugins(normalizedRelDir);
    return diffQualityPluginSnapshot(consumerRoot, before);
  }

  await assertConsumerPath(consumerRoot, pluginDir, 'quality plugin directory');
  await mkdir(pluginDir, { recursive: true });
  for (const name of changed) {
    const target = path.join(pluginDir, name);
    await assertConsumerPath(consumerRoot, target, 'quality plugin file');
    const content = expected.get(name);
    if (content !== undefined) await writeFileAtomic(target, content);
  }
  for (const name of stale) {
    const target = path.join(pluginDir, name);
    await assertConsumerPath(consumerRoot, target, 'stale quality plugin file');
    await rm(target, { force: true });
  }
  const appliedFiles = [...new Set([...changed, ...stale])]
    .sort()
    .map((name) => `${normalizedRelDir}/${name}`);
  return recordMigration({
    id: 'rerender-quality-plugins',
    status: 'applied',
    files: appliedFiles,
    detail: `re-rendered ${changed.length} quality policy file(s)${stale.length > 0 ? ` and removed ${stale.length} stale plugin copy(s)` : ''} in ${normalizedRelDir}`,
  });
}
