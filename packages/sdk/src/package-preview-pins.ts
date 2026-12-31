import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { BUN_LOCKFILE_MAX_BYTES, parseBunLockText } from './bun-lockfile.ts';
import { sdkDependencyOverrides } from './consumer-dependency-overrides.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import {
  CANONICAL_RELEASE_BOUNDARY_MANIFESTS,
  discoverConsumerManifests,
  formatInstallError,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import {
  removeJsonProperty,
  updateManifestDependencySpec,
} from './consumer-update/manifest-edit.ts';
import { archiveFromSpec } from './consumer-update/paths.ts';
import {
  type DependencySection,
  INSTALL_DEPENDENCY_SECTIONS,
} from './consumer-update/schemas.ts';
import { escapeRegExp } from './dev-sdk/contract.ts';
import { lstatOrNull } from './fs-presence.ts';
import { isLegacyPackageSpec } from './legacy-consumer-forms.ts';
import { PREVIEW_SHORT_HASH_LENGTH } from './package-preview-contract.ts';
import { writeProjectFile } from './project-file.ts';

/*
 * A previewed package reaches a consumer twice: directly, through the manifests that declare it,
 * and through the packages that depend on it, which an install resolves from the registry at the
 * version they name. Two builds of one version then run side by side. The preview pins every copy
 * of an install root through `overrides.<name>` in that root's manifest, the only place Bun reads
 * an override from, and the lockfile is read back to prove each copy resolves to the archive.
 */

const JsonObjectSchema = z.record(z.string(), z.unknown());

/** Every section of a manifest that declares `name`, with the spec it declares. */
export function allDeclaredSpecs(
  parsed: Record<string, unknown>,
  name: string,
): { section: DependencySection; spec: string }[] {
  const found: { section: DependencySection; spec: string }[] = [];
  for (const section of INSTALL_DEPENDENCY_SECTIONS) {
    const group = JsonObjectSchema.safeParse(parsed[section]);
    const spec = group.success ? group.data[name] : undefined;
    if (typeof spec === 'string') found.push({ section, spec });
  }
  return found;
}

/** One copy of a package the lockfile of an install root resolves: its key and where it comes from. */
interface LockedCopy {
  readonly key: string;
  readonly resolution: string;
}

/** The copies of `name` in `<installRoot>/bun.lock`: none without a lockfile, a reason when it does not read. */
async function lockedCopies(
  installRoot: string,
  name: string,
): Promise<{ copies: LockedCopy[] } | { unreadable: string }> {
  let text: string | null;
  try {
    text = await readBoundedRegularFileOrNull(
      path.join(installRoot, 'bun.lock'),
      BUN_LOCKFILE_MAX_BYTES,
    );
  } catch (error) {
    // tolerates: symlinked, empty, oversized or unreadable bun.lock reports an invalid preview instead of crashing doctor.
    return { unreadable: `cannot be read (${formatInstallError(error)})` };
  }
  if (text === null) return { copies: [] };
  const parsed = parseBunLockText(text);
  if (!parsed.ok) return { unreadable: `does not read as a bun.lock (${parsed.reason})` };
  const copies: LockedCopy[] = [];
  for (const [key, entry] of Object.entries(parsed.lock.packages)) {
    const resolved = entry[0];
    if (
      (key === name || key.endsWith(`/${name}`)) &&
      typeof resolved === 'string' &&
      resolved.startsWith(`${name}@`)
    )
      copies.push({ key, resolution: resolved.slice(name.length + 1) });
  }
  return { copies };
}

/** Whether the lockfile of `installRoot` resolves any copy of `name`. */
async function locksAnyCopy(installRoot: string, name: string): Promise<boolean> {
  const read = await lockedCopies(installRoot, name);
  return 'copies' in read && read.copies.length > 0;
}

/**
 * Every copy of `name` the lockfile of `installRoot` resolves to something other than the archive,
 * each said as the reason it is not the preview. A build of the same version is still another build.
 */
async function strayCopies(
  root: string,
  installRoot: string,
  name: string,
  archive: string,
): Promise<string[]> {
  const lock = path.relative(root, path.join(installRoot, 'bun.lock')) || 'bun.lock';
  const read = await lockedCopies(installRoot, name);
  if ('unreadable' in read) return [`${lock} ${read.unreadable}`];
  return read.copies
    .filter(
      (copy) =>
        path.resolve(installRoot, copy.resolution.replace(/^file:/u, '')) !== archive,
    )
    .map(
      (copy) =>
        `${lock} resolves ${copy.key} to ${copy.resolution}, not to ${path.relative(root, archive)}`,
    );
}

/** Whether `archive` is one of the preview archives of the package under `<root>/vendor/<slug>/`. */
function isPreviewArchive(root: string, slug: string, archive: string | null): boolean {
  if (archive === null) return false;
  const relative = path.relative(path.join(root, 'vendor', slug), archive);
  const pattern = new RegExp(
    `^${escapeRegExp(slug)}-preview-[0-9a-f]{${PREVIEW_SHORT_HASH_LENGTH}}\\.tgz$`,
    'u',
  );
  return !relative.includes(path.sep) && pattern.test(relative);
}

/**
 * The entries of `overrides` and `resolutions` in `file` that force `name` and are neither the
 * preview's own `overrides.<name>` nor a retired legacy override being migrated.
 */
export async function foreignOverrides(
  root: string,
  file: string,
  name: string,
  slug: string,
): Promise<string[]> {
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  return sdkDependencyOverrides(manifest, new Set([name]))
    .filter(
      (entry) =>
        !(
          entry.field === 'overrides' &&
          entry.path.length === 1 &&
          entry.path[0] === name &&
          (isPreviewArchive(root, slug, archiveFromSpec(file, entry.spec)) ||
            isLegacyPackageSpec(entry.spec, name))
        ),
    )
    .map(
      (entry) =>
        `${path.relative(root, file)} sets ${[entry.field, ...entry.path].join(' > ')} to ${entry.spec}`,
    );
}

/** Point `overrides.<name>` of the manifest `file` at `spec`, keeping the rest of the file as it is. */
export async function pinOverride(
  file: string,
  name: string,
  spec: string,
): Promise<void> {
  const text = await readFile(file, 'utf8');
  const parsed = JsonObjectSchema.parse(JSON.parse(text));
  const overrides = JsonObjectSchema.optional().parse(parsed.overrides) ?? {};
  await writeProjectFile(
    file,
    updateManifestDependencySpec({
      text,
      section: 'overrides',
      name,
      spec,
      expected: { ...parsed, overrides: { ...overrides, [name]: spec } },
    }),
  );
}

/**
 * Remove `field.<name>` (`overrides` or `resolutions`) from `file` when its string value matches
 * `matches`, pruning an empty parent object while preserving surrounding JSON formatting.
 */
export async function unpinOverrideMatching(
  file: string,
  name: string,
  matches: (spec: string) => boolean,
  confirm: boolean,
  field: 'overrides' | 'resolutions' = 'overrides',
): Promise<boolean> {
  const text = await readBoundedRegularFileOrNull(file);
  if (text === null) return false;
  const parsed = JsonObjectSchema.parse(JSON.parse(text));
  const section = JsonObjectSchema.optional().parse(parsed[field]);
  const spec = section?.[name];
  if (section === undefined || typeof spec !== 'string' || !matches(spec)) return false;
  if (!confirm) return true;
  const updated = removeJsonProperty(text, [field, name], 1);
  if (updated === null) return false;
  await writeProjectFile(file, updated);
  return true;
}

const FIXTURE_FOLDER = /(?:^|\/)(?:fixtures?|__fixtures__)\//;

/**
 * Whether something installs `file`: the root, a workspace member, the release runner's own folder
 * (new ones have no lockfile yet), or a folder with a lockfile of its own. Any other `package.json`
 * is a file that happens to be named so, such as a template another program copies elsewhere. In a
 * folder of fixtures a lockfile proves nothing: it is what a test reads, and rewriting it breaks the test.
 */
async function isInstalled(root: string, file: string): Promise<boolean> {
  const directory = path.dirname(file);
  if (
    directory === root ||
    CANONICAL_RELEASE_BOUNDARY_MANIFESTS.has(relativePosix(root, file))
  )
    return true;
  if (!FIXTURE_FOLDER.test(relativePosix(root, file)))
    for (const lock of ['bun.lock', 'bun.lockb'])
      if ((await lstatOrNull(path.join(directory, lock))) !== null) return true;
  const { packageRoots } = await resolveConsumerInstallRoots(root, [file]);
  return packageRoots.get(file) !== directory;
}

/**
 * The `package.json` files of the consumer: those a preview considers (root, workspace members, the
 * release runner and standalone folders with a lockfile), and those nothing installs, which it
 * neither changes nor installs into and names instead.
 */
export async function previewManifests(
  root: string,
): Promise<{ installed: string[]; skipped: string[] }> {
  const discovered = await discoverConsumerManifests(root, { strict: false });
  const installed: string[] = [];
  const skipped: string[] = [];
  /* One that does not read stays in: its own reader names what is wrong with it. */
  for (const { file, parsed } of discovered.manifests)
    if (parsed === null || (await isInstalled(root, file))) installed.push(file);
    else skipped.push(file);
  return { installed, skipped };
}

/** The manifests of the consumer something installs. */
export async function consumerManifests(root: string): Promise<string[]> {
  return (await previewManifests(root)).installed;
}

/**
 * Resolve install boundaries of the consumer by workspace membership (never lockfile existence),
 * returning sorted unique install roots and the map from each manifest file to its install root.
 */
export async function installRootsFor(
  root: string,
  extraManifests: readonly string[] = [],
): Promise<{ roots: string[]; packageRoots: Map<string, string> }> {
  const candidates = new Set<string>([
    ...(await consumerManifests(root)),
    ...extraManifests.map((file) => path.resolve(root, file)),
  ]);
  const existing: string[] = [];
  for (const file of candidates) {
    if ((await lstatOrNull(file)) !== null) existing.push(file);
  }
  if (existing.length === 0) return { roots: [], packageRoots: new Map() };
  const topology = await resolveConsumerInstallRoots(root, existing);
  return {
    roots: [...new Set(topology.roots)].sort(),
    packageRoots: topology.packageRoots,
  };
}

/**
 * The install roots that resolve `name`: those a declaring manifest installs into (by workspace
 * membership), and those whose lockfile holds a copy through another package.
 */
export async function rootsResolving(
  root: string,
  name: string,
  declaring: readonly string[],
): Promise<string[]> {
  const { roots: all, packageRoots } = await installRootsFor(root, declaring);
  const boundaries = new Set(
    declaring.map((file) => packageRoots.get(path.resolve(root, file)) ?? root),
  );
  const resolved: string[] = [];
  for (const installRoot of all)
    if (boundaries.has(installRoot) || (await locksAnyCopy(installRoot, name)))
      resolved.push(installRoot);
  return resolved;
}

/** Install roots among `candidates` whose lockfile resolves a copy of `name` other than `archive`. */
export async function installRootsWithStrayCopies(
  root: string,
  candidates: readonly string[],
  name: string,
  archive: string,
): Promise<string[]> {
  const affected: string[] = [];
  for (const installRoot of candidates) {
    if ((await strayCopies(root, installRoot, name, archive)).length > 0) {
      affected.push(installRoot);
    }
  }
  return affected;
}

/** Every copy of `name` an install root of the consumer resolves to something other than `archive`. */
export async function strayCopiesOf(root: string, name: string, archive: string) {
  const { roots } = await installRootsFor(root);
  const proved = await rootsToProve(root, name);
  const stray: string[] = [];
  for (const installRoot of roots)
    if (proved.has(installRoot) || (await locksAnyCopy(installRoot, name)))
      stray.push(...(await strayCopies(root, installRoot, name, archive)));
  return stray;
}

/**
 * The install roots whose lockfile has to read: the consumer itself, its release runner, and every one a
 * manifest that declares `name` installs into. The first two may hold a copy through another package.
 */
async function rootsToProve(root: string, name: string): Promise<Set<string>> {
  const { packageRoots } = await installRootsFor(root);
  const proved = new Set<string>();
  for (const [file, installRoot] of packageRoots) {
    const parsed = JsonObjectSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    if (
      installRoot === root ||
      CANONICAL_RELEASE_BOUNDARY_MANIFESTS.has(relativePosix(root, file)) ||
      allDeclaredSpecs(parsed, name).length > 0
    )
      proved.add(installRoot);
  }
  return proved;
}

/**
 * The lockfiles that do not read of the roots to prove: what an install would leave there could not be
 * told. A lockfile of any other folder, such as one a test keeps as its input, is not asked about.
 */
export async function unreadableLocksOf(root: string, name: string): Promise<string[]> {
  const found: string[] = [];
  for (const installRoot of await rootsToProve(root, name)) {
    const read = await lockedCopies(installRoot, name);
    if ('unreadable' in read)
      found.push(
        `${relativePosix(root, path.join(installRoot, 'bun.lock'))} ${read.unreadable}`,
      );
  }
  return found;
}
