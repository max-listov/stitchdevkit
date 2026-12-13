import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { BUN_LOCKFILE_MAX_BYTES, parseBunLockText } from './bun-lockfile.ts';
import { sdkDependencyOverrides } from './consumer-dependency-overrides.ts';
import { workspaceManifestFiles } from './consumer-install-roots.ts';
import { updateManifestDependencySpec } from './consumer-update/manifest-edit.ts';
import { archiveFromSpec } from './consumer-update/paths.ts';
import { lstatOrNull } from './fs-presence.ts';

/*
 * A previewed package reaches a consumer twice: directly, through the manifests that declare it,
 * and through the packages that depend on it, which an install resolves from the registry at the
 * version they name. Two builds of one version then run side by side. The preview pins every copy
 * of an install root through `overrides.<name>` in that root's manifest, the only place Bun reads
 * an override from, and the lockfile is read back to prove each copy resolves to the archive.
 */

const JsonObjectSchema = z.record(z.string(), z.unknown());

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
  const text = await readBoundedRegularFileOrNull(
    path.join(installRoot, 'bun.lock'),
    BUN_LOCKFILE_MAX_BYTES,
  );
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
  return (
    !relative.includes(path.sep) &&
    relative.startsWith(`${slug}-preview-`) &&
    relative.endsWith('.tgz')
  );
}

/**
 * The entries of `overrides` and `resolutions` in `file` that force `name` and are not the
 * preview's own `overrides.<name>`: a preview never writes over a decision it did not make.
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
          isPreviewArchive(root, slug, archiveFromSpec(file, entry.spec))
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
  await writeFileAtomic(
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
 * Take `overrides.<name>` out of the manifest `file` when it points at `archive`, and the field with
 * it when nothing else is left in it; without `confirm` only say whether it would. Returns whether
 * the manifest pins the archive.
 */
export async function unpinOverride(
  file: string,
  name: string,
  archive: string,
  confirm: boolean,
): Promise<boolean> {
  const text = await readFile(file, 'utf8');
  const parsed = JsonObjectSchema.parse(JSON.parse(text));
  const overrides = JsonObjectSchema.optional().parse(parsed.overrides);
  const spec = overrides?.[name];
  if (
    overrides === undefined ||
    typeof spec !== 'string' ||
    archiveFromSpec(file, spec) !== archive
  )
    return false;
  if (!confirm) return true;
  const { [name]: _pinned, ...rest } = overrides;
  const { overrides: _all, ...others } = parsed;
  const next = Object.keys(rest).length > 0 ? { ...parsed, overrides: rest } : others;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = /^([ \t]+)"/mu.exec(text)?.[1] ?? '  ';
  await writeFileAtomic(
    file,
    `${JSON.stringify(next, null, indent).replaceAll('\n', newline)}${newline}`,
  );
  return true;
}

/** Every manifest of the consumer a release installs from: the root, its workspaces, a release runner. */
export async function consumerManifests(root: string): Promise<string[]> {
  const files = new Set([path.join(root, 'package.json')]);
  for (const file of await workspaceManifestFiles(root)) files.add(file);
  for (const relative of [
    'scripts/release/package.json',
    'scripts/releases/package.json',
  ])
    if ((await lstatOrNull(path.join(root, relative))) !== null)
      files.add(path.join(root, relative));
  return [...files].sort();
}

/** The install roots of the consumer: its root, and every manifest beside a lockfile of its own. */
export async function installRoots(root: string): Promise<string[]> {
  const roots = new Set([root]);
  for (const file of await consumerManifests(root))
    if ((await lstatOrNull(path.join(path.dirname(file), 'bun.lock'))) !== null)
      roots.add(path.dirname(file));
  return [...roots].sort();
}

/**
 * The install roots that resolve `name`: those a declaring manifest installs into, and those whose
 * lockfile holds a copy through another package. Each is pinned to the preview through its overrides.
 */
export async function rootsResolving(
  root: string,
  name: string,
  declaring: readonly string[],
): Promise<string[]> {
  const all = await installRoots(root);
  /* A manifest installs into the root beside it when it has a lockfile of its own, else into the consumer root. */
  const boundaries = new Set(
    declaring.map((file) =>
      all.includes(path.dirname(file)) ? path.dirname(file) : root,
    ),
  );
  const roots: string[] = [];
  for (const installRoot of all)
    if (boundaries.has(installRoot) || (await locksAnyCopy(installRoot, name)))
      roots.push(installRoot);
  return roots;
}

/** Every copy of `name` an install root of the consumer resolves to something other than `archive`. */
export async function strayCopiesOf(root: string, name: string, archive: string) {
  const stray: string[] = [];
  for (const installRoot of await installRoots(root))
    stray.push(...(await strayCopies(root, installRoot, name, archive)));
  return stray;
}
