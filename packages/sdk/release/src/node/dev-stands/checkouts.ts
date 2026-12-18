import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { isMissing } from '../../../../src/index.ts';
import { loadDevStandPassportsByRoot } from '../../host-apps/dev-stand-discovery.ts';
import { DevStandIdSchema, type NodeDevStandDeclaration } from './contract.ts';
import { DevStandError } from './errors.ts';
import type { DevStandCheckoutsPolicy } from './parking-policy.ts';

/** How deep below a root a checkout is looked for: `<root>/<project>/<checkout>`. */
const MAX_CHECKOUT_DEPTH = 2;
/** Directories read while looking; a root with more is a declaration to narrow, not to guess. */
const MAX_DIRECTORIES_READ = 4_096;

/** A Git checkout of a package: a `.git` (a directory, or the file of a worktree) and a `package.json`. */
function isCheckout(entries: readonly Dirent[]): boolean {
  const names = new Map(entries.map((entry) => [entry.name, entry]));
  const git = names.get('.git');
  const manifest = names.get('package.json');
  return (
    (git?.isDirectory() === true || git?.isFile() === true) && manifest?.isFile() === true
  );
}

/** A directory looked into: not hidden, not installed dependencies, not a symbolic link. */
const isSearched = (entry: Dirent): boolean =>
  entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules';

async function readDirectory(directory: string): Promise<Dirent[] | null> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw new DevStandError(
      'policy-unreadable',
      `checkout root ${directory} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Every checkout at or below the declared roots, as real paths, in a stable order. A root that does
 * not exist holds none; one that cannot be read, or holds more directories than a node's projects
 * do, is refused, because a park decided from half a tree is not one.
 */
async function findCheckouts(roots: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  let read = 0;
  for (const declared of roots) {
    const info = await lstat(declared).catch((error: unknown) => {
      // tolerates: a declared root that is not there holds no checkout.
      if (isMissing(error)) return null;
      throw error;
    });
    if (info === null || info.isSymbolicLink() || !info.isDirectory()) continue;
    const queue: { directory: string; depth: number }[] = [
      { directory: await realpath(declared), depth: 0 },
    ];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      read += 1;
      if (read > MAX_DIRECTORIES_READ)
        throw new DevStandError(
          'policy-unreadable',
          `checkout roots ${roots.join(', ')} hold more than ${MAX_DIRECTORIES_READ} directories within ${MAX_CHECKOUT_DEPTH} levels; declare narrower roots in dev-stand-parking.json`,
        );
      const entries = await readDirectory(next.directory);
      if (entries === null) continue;
      if (isCheckout(entries)) {
        found.add(next.directory);
        continue;
      }
      if (next.depth >= MAX_CHECKOUT_DEPTH) continue;
      for (const entry of entries
        .filter(isSearched)
        .sort((a, b) => a.name.localeCompare(b.name)))
        queue.push({
          directory: path.join(next.directory, entry.name),
          depth: next.depth + 1,
        });
    }
  }
  return [...found].sort();
}

/**
 * The id a checkout is parked under: its path below the root it was found in, with a directory
 * repeated as its own child (`<project>/<project>`) named once, in the stand id alphabet. One that
 * another stand or checkout already holds takes a suffix of its path's digest.
 */
function checkoutId(
  checkout: string,
  roots: readonly string[],
  taken: Set<string>,
): string {
  const root = roots
    .filter((candidate) => checkout === candidate || checkout.startsWith(`${candidate}/`))
    .sort((a, b) => b.length - a.length)[0];
  const relative = root === undefined ? '' : path.relative(root, checkout);
  const segments = (
    relative === '' ? [path.basename(checkout)] : relative.split('/')
  ).filter((segment, index, all) => index === 0 || segment !== all[index - 1]);
  const slug = segments
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 110);
  const base = slug.length > 0 ? slug : 'checkout';
  const id = taken.has(base) ? `${base}-${sha256Hex(checkout).slice(0, 8)}` : base;
  taken.add(id);
  return DevStandIdSchema.parse(id);
}

/** Unit files read for the paths they run from; a directory with more is refused, not sampled. */
const MAX_UNIT_FILES_READ = 4_096;
const UNIT_PATH_KEYS =
  /^\s*(?:WorkingDirectory|RootDirectory|ExecStart|ExecStartPre|ExecStartPost|ExecStop|ExecReload|ExecCondition)\s*=\s*(.*)$/;

/**
 * The absolute paths the service units in `directory` run from or run: their `WorkingDirectory=`
 * and the program of every `Exec…=` line. A checkout one of them names is used by a unit DevKit did
 * not install (a timer's job, a hand-written service), which starts again between two sweeps and
 * finds nothing if the checkout was parked.
 */
export async function unitReferencedPaths(directory: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw new DevStandError(
      'policy-unreadable',
      `the units in ${directory} cannot be read, so the checkouts they use are unknown: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const units = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith('.service'),
  );
  if (units.length > MAX_UNIT_FILES_READ)
    throw new DevStandError(
      'policy-unreadable',
      `${directory} holds more than ${MAX_UNIT_FILES_READ} service units; the checkouts they use are not guessed`,
    );
  const found = new Set<string>();
  for (const unit of units) {
    let text: string;
    try {
      text = await readFile(path.join(directory, unit.name), 'utf8');
    } catch (error) {
      if (isMissing(error)) continue;
      throw new DevStandError(
        'policy-unreadable',
        `unit ${unit.name} cannot be read, so the checkouts it uses are unknown`,
        { cause: error },
      );
    }
    for (const line of text.split('\n')) {
      const value = UNIT_PATH_KEYS.exec(line)?.[1]
        ?.trim()
        .replace(/^[-@:+!]+/, '');
      const first = value?.split(/\s+/)[0]?.replace(/^"|"$/g, '');
      if (first !== undefined && path.isAbsolute(first)) found.add(path.resolve(first));
    }
  }
  return [...found];
}

/**
 * The checkouts the parking policy names, as stands without roles. A checkout that is a stand's
 * root is that stand's, and is left to it, as is one a unit of the node runs from. The project of a checkout is its passport's, so the
 * node's permanent projects stay unparked whichever directory holds them.
 */
export async function discoverCheckoutStands(input: {
  policy: DevStandCheckoutsPolicy;
  stands: readonly NodeDevStandDeclaration[];
  /** Paths other units run from or run (`unitReferencedPaths`): a checkout holding one is theirs. */
  usedPaths?: readonly string[];
}): Promise<NodeDevStandDeclaration[]> {
  const roots: string[] = [];
  for (const root of input.policy.roots)
    roots.push(
      // tolerates: a declared root that is not there is matched as declared and holds no checkout.
      await realpath(root).catch(() => path.resolve(root)),
    );
  const standRoots = new Set<string>();
  for (const stand of input.stands)
    standRoots.add(
      // tolerates: a stand whose root does not resolve is compared as declared.
      await realpath(stand.projectRoot).catch(() => path.resolve(stand.projectRoot)),
    );
  const used = input.usedPaths ?? [];
  const checkouts = (await findCheckouts(input.policy.roots)).filter(
    (checkout) =>
      !standRoots.has(checkout) &&
      !used.some((file) => file === checkout || file.startsWith(`${checkout}/`)),
  );
  const taken = new Set(input.stands.map((stand) => stand.id));
  const ids = checkouts.map((checkout) => checkoutId(checkout, roots, taken));
  const passports = await loadDevStandPassportsByRoot(
    checkouts.map((checkout, index) => ({
      unit: `${ids[index]}.service`,
      validUnit: true,
      standId: ids[index] ?? 'checkout',
      declaredProjectId: null,
      projectRoot: checkout,
      roleId: 'default',
      timer: null,
    })),
  );
  return checkouts.map((checkout, index) => {
    const id = ids[index] ?? 'checkout';
    return {
      id,
      projectId: passports.get(checkout)?.projectId ?? id,
      projectRoot: checkout,
      permanent: false,
      recoverablePaths: [...input.policy.recoverablePaths],
      roles: [],
      activity: { idleAfterSeconds: input.policy.idleAfterSeconds, ignoredPaths: [] },
    };
  });
}
