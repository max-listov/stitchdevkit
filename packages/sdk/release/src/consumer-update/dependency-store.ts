import { lstat, readdir, readFile, readlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';

/** Where the isolated linker keeps one directory per installed package version. */
const STORE = path.join('node_modules', '.bun');
/** The store's own directory of hoisted links; not a package. */
const STORE_LINKS = 'node_modules';

export const DependencyStorePruneSchema = z.strictObject({
  root: z.string().startsWith('/'),
  /** Entries the lockfile names or a link still reaches. */
  kept: z.number().int().nonnegative(),
  /** Entries that were removed, or would be in a check. */
  removed: z.array(z.string().min(1)),
  applied: z.boolean(),
  /** Why nothing was examined, when nothing was: no isolated store, or no lockfile to read it against. */
  skipped: z.enum(['no-store', 'no-lockfile']).nullable(),
});
export type DependencyStorePrune = z.infer<typeof DependencyStorePruneSchema>;

/**
 * Remove the package versions a project's dependency store still holds and no longer installs.
 *
 * Bun's isolated linker adds a directory per version under `node_modules/.bun` and never removes
 * one: after `is-number` 6.0.0 → 7.0.0 both stay, through a frozen reinstall too (Bun 1.4.5). On a
 * node that updates a dependency every day the store is mostly history — measured, 6.7 GiB in
 * 1021 entries no lockfile names in one project, against 2.2 GiB installed.
 *
 * An entry goes only when both are true: the lockfile does not name its package at its version,
 * and no link reaches it — from the `node_modules` of the project or of a workspace package, from
 * the store's hoisted links, or from an entry that is itself kept. Either alone is not enough: a name the lockfile writes in a
 * form this reader does not derive (a git or tarball source) is kept by the link that installs it,
 * and a link nobody cleaned is not what makes a version installed.
 */
export async function pruneDependencyStore(input: {
  root: string;
  /** Report what would go and remove nothing. */
  check?: boolean;
}): Promise<DependencyStorePrune> {
  const root = path.resolve(input.root);
  const store = path.join(root, STORE);
  const applied = input.check !== true;
  const names = await orNullWhenAbsent(() => readdir(store));
  if (names === null) return { root, kept: 0, removed: [], applied, skipped: 'no-store' };
  const lock = await orNullWhenAbsent(() =>
    readFile(path.join(root, 'bun.lock'), 'utf8'),
  );
  if (lock === null)
    return { root, kept: 0, removed: [], applied, skipped: 'no-lockfile' };
  const entries = names.filter((name) => name !== STORE_LINKS).sort();
  const known = new Set(entries);
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (entry: string | null) => {
    if (entry === null || !known.has(entry) || reached.has(entry)) return;
    reached.add(entry);
    queue.push(entry);
  };
  for (const modules of [
    ...(await installedModulesDirectories(root)),
    path.join(store, STORE_LINKS),
  ])
    for (const linked of await linkedEntries(modules, store)) reach(linked);
  for (let entry = queue.shift(); entry !== undefined; entry = queue.shift())
    for (const linked of await linkedEntries(
      path.join(store, entry, 'node_modules'),
      store,
    ))
      reach(linked);
  const removed = entries.filter(
    (entry) => !reached.has(entry) && !lockNames(lock, entry),
  );
  if (applied)
    for (const entry of removed)
      await rm(path.join(store, entry), { recursive: true, force: true });
  return { root, kept: entries.length - removed.length, removed, applied, skipped: null };
}

/** Directories a workspace package is not looked for in. */
const NOT_A_PACKAGE = new Set(['node_modules', '.git']);
/** Deep enough for `apps/<group>/<package>`; a workspace package is not nested deeper than that. */
const WORKSPACE_DEPTH = 4;

/** Every `node_modules` of the project and of its workspace packages: where the linker writes the links of what is installed. */
async function installedModulesDirectories(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    const entries =
      (await orNullWhenAbsent(() => readdir(directory, { withFileTypes: true }))) ?? [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'node_modules') found.push(path.join(directory, entry.name));
      else if (!NOT_A_PACKAGE.has(entry.name) && depth < WORKSPACE_DEPTH)
        await visit(path.join(directory, entry.name), depth + 1);
    }
  };
  await visit(root, 0);
  return found;
}

/** The store entries the links of one `node_modules` directory point into, scoped packages included. */
async function linkedEntries(directory: string, store: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (current: string, scoped: boolean): Promise<void> => {
    const names = (await orNullWhenAbsent(() => readdir(current))) ?? [];
    for (const name of names) {
      const entry = path.join(current, name);
      const status = await orNullWhenAbsent(() => lstat(entry));
      if (!status) continue;
      if (status.isSymbolicLink()) {
        const target = path.resolve(current, await readlink(entry));
        const relative = path.relative(store, target);
        if (!relative.startsWith('..') && !path.isAbsolute(relative))
          found.push(relative.split(path.sep)[0] ?? '');
      } else if (!scoped && status.isDirectory() && name.startsWith('@'))
        await visit(entry, true);
    }
  };
  await visit(directory, false);
  return found;
}

/**
 * Whether the lockfile names the package of a store entry at its version. The entry is the
 * package name with `/` written as `+`, `@`, the version, and for a package resolved against
 * peers a `+<hash>` after it: `@scope+name@1.2.3+0123456789abcdef`.
 */
function lockNames(lock: string, entry: string): boolean {
  const at = entry.lastIndexOf('@');
  if (at <= 0) return false;
  const name = entry.slice(0, at).replaceAll('+', '/');
  const version = entry.slice(at + 1).replace(/\+[0-9a-f]{16}$/u, '');
  return lock.includes(`"${name}@${version}"`);
}
