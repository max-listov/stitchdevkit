import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * What a cached build was built from, as a name.
 *
 * Two fixtures in this suite cache an expensive build so that one run does not
 * repeat it: a bundle and nine standalone binaries. Both used to answer "is the
 * cache still good?" by comparing modification times against the newest source
 * file, and both used a fixed path in `/tmp` to hold it.
 *
 * Each half had a failure the other could not see. The fixed path belongs to
 * whoever created it first, so a cache written by a privileged run is
 * unwritable by the unprivileged gates — a real release refused that way.
 * And a modification time is not the content: `git checkout` writes an old file
 * with a new timestamp, a copied tree writes new files with old ones. A cache
 * keyed on either is a cache that is *usually* right.
 *
 * A digest of the sources removes the question rather than answering it. It
 * names what the artefact was built from, so a stale entry cannot be mistaken
 * for a fresh one — it simply has a different name and is never looked at.
 *
 * Memoised per process because it reads the tree: `bun test --parallel` gives
 * each file its own process, and within one process every entrypoint shares the
 * same answer.
 */
const digests = new Map<string, Promise<string>>();

async function sourceFiles(
  root: string,
  options: { published?: boolean; excludedRoot?: string; optional?: boolean } = {},
): Promise<string[]> {
  if (root === options.excludedRoot) return [];
  const entry = await lstat(root).catch((error: unknown) => {
    // tolerates: a root that is not there, when the caller says it may be absent (a package manager nests only what it must).
    if (
      options.optional &&
      error instanceof Error &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw error;
  });
  if (entry === null) return [];
  if (entry.isFile())
    return options.published || /\.(?:[cm]?js|tsx?|json)$/.test(root) ? [root] : [];
  if (!entry.isDirectory()) throw new Error(`compiled-source-not-regular: ${root}`);
  const files: string[] = [];
  for (const child of await readdir(root, { withFileTypes: true })) {
    const target = path.join(root, child.name);
    if (target === options.excludedRoot) continue;
    if (child.isDirectory()) files.push(...(await sourceFiles(target, options)));
    else if (child.isFile()) {
      if (options.published || /\.(?:[cm]?js|tsx?|json)$/.test(child.name))
        files.push(target);
    } else if (options.published)
      throw new Error(`compiled-source-not-regular: ${target}`);
  }
  return files.sort();
}

const PublishedInputsSchema = z.object({ files: z.array(z.string().min(1)).min(1) });

/** Build inputs follow the publication declaration, never a sibling test's scratch. */
async function publishedSources(packageRoot: string): Promise<string[]> {
  const metadata = PublishedInputsSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  const physicalRoot = await realpath(packageRoot);
  const files: string[] = [];
  for (const declared of metadata.files) {
    const target = path.resolve(packageRoot, declared);
    const relative = path.relative(packageRoot, target);
    if (
      !relative ||
      path.isAbsolute(declared) ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error(`compiled-source-outside-package: ${declared}`);
    let component = physicalRoot;
    for (const part of relative.split(path.sep)) {
      component = path.join(component, part);
      const entry = await lstat(component);
      if (entry.isSymbolicLink())
        throw new Error(`compiled-source-not-regular: ${component}`);
    }
    files.push(...(await sourceFiles(target, { published: true })));
  }
  return files;
}

async function optionalFile(file: string): Promise<string[]> {
  try {
    await readFile(file);
    return [file];
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Source modules may sit below the one owning package; their directories have no manifest. */
export async function owningPackageRoot(root: string): Promise<string | null> {
  let directory = path.dirname(root);
  while (true) {
    if ((await optionalFile(path.join(directory, 'package.json'))).length)
      return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/** The `node_modules` an installed package sits in, whether it is scoped (`@scope/name`) or not. */
function installedNodeModules(packageRoot: string): string | null {
  const parent = path.dirname(packageRoot);
  if (path.basename(parent) === 'node_modules') return parent;
  const grandparent = path.dirname(parent);
  return path.basename(parent).startsWith('@') &&
    path.basename(grandparent) === 'node_modules'
    ? grandparent
    : null;
}

async function computeSourceDigest(root: string): Promise<string> {
  const packageRoot = await owningPackageRoot(root);
  const files = new Set(await sourceFiles(root));
  if (packageRoot !== null) {
    const workspaceRoot = path.resolve(packageRoot, '../..');
    const installedIn = installedNodeModules(packageRoot);
    for (const file of await optionalFile(path.join(packageRoot, 'package.json')))
      files.add(file);
    for (const file of await publishedSources(packageRoot)) files.add(file);
    // A compiled entry imports package metadata, sibling sources and vendored JS.
    // The lock also freezes external dependency bytes; TS-only keys miss all three.
    if (path.dirname(packageRoot) === path.join(workspaceRoot, 'packages')) {
      const lock = await optionalFile(path.join(workspaceRoot, 'bun.lock'));
      if (lock.length) {
        for (const file of [
          ...lock,
          ...(await optionalFile(path.join(workspaceRoot, 'package.json'))),
        ])
          files.add(file);
      }
    } else if (installedIn !== null) {
      // Installed conformance bundles import declared modules, SDK dependencies
      // and the test consumer's direct libraries. Each owns its part of the key.
      for (const file of [
        ...(await optionalFile(path.join(path.dirname(installedIn), 'package.json'))),
        ...(await optionalFile(path.join(path.dirname(installedIn), 'bun.lock'))),
        ...(await sourceFiles(installedIn, {
          excludedRoot: packageRoot,
        })),
        // The package manager nests a dependency here only where the consumer's own copy differs.
        ...(await sourceFiles(path.join(packageRoot, 'node_modules'), {
          published: true,
          optional: true,
        })),
      ])
        files.add(file);
    }
  }
  const hash = createHash('sha256');
  hash.update(`${Bun.version}\0${process.platform}\0${process.arch}\0`);
  const sorted = [...files].sort();
  const READ_BATCH_SIZE = 32;
  for (let start = 0; start < sorted.length; start += READ_BATCH_SIZE) {
    const batch = sorted.slice(start, start + READ_BATCH_SIZE);
    const contents = await Promise.all(batch.map((file) => readFile(file)));
    for (let index = 0; index < batch.length; index += 1) {
      const file = batch[index];
      const bytes = contents[index];
      if (file === undefined || bytes === undefined) continue;
      /* The path is hashed too: moving a file changes the program. */
      hash.update(path.relative(root, file));
      hash.update('\0');
      hash.update(bytes);
      hash.update('\0');
    }
  }
  return hash.digest('hex').slice(0, 16);
}

export function sourceDigest(root: string): Promise<string> {
  const known = digests.get(root);
  if (known) return known;
  const computed = computeSourceDigest(root);
  digests.set(root, computed);
  return computed;
}
