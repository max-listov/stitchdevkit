import type { Stats } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, lstatOrNull } from '../../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import {
  DEV_STAND_NEXT_CACHE_REMOVING_PREFIX,
  type DevStandNextCacheEntryRefusal,
  type DevStandNextCacheIdentity,
  type DevStandNextCacheKind,
} from './next-cache-schema.ts';

const MAX_NEXT_SEARCH_DEPTH = 4;
const MAX_DIRECTORIES_VISITED = 2_048;
const MAX_NEXT_ENV_BYTES = 65_536;
const DEFAULT_NEXT_DIRECTORY = '.next';

const SKIPPED_SEARCH_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  'target',
  'releases',
]);

const NEXT_CONFIG_FILE = /^next\.config\.(?:js|mjs|cjs|ts|mts)$/;
/** The line Next.js writes into `next-env.d.ts`, naming the directory it last wrote to. */
const NEXT_ENV_TYPES = /["']\.\/([^"'\n]+?)\/(?:dev\/)?types\/routes\.d\.ts["']/;
/** Together only Next.js writes them: a bundler that also has a `build-manifest.json` has no second one. */
const NEXT_DEV_FILES = ['build-manifest.json', 'prerender-manifest.json'] as const;
const NEXT_BUILD_FILES = ['BUILD_ID', 'build-manifest.json'] as const;
/** What `.next` holds beside a build and its cache. */
const NOT_A_BUILD = new Set(['dev', 'diagnostics', 'lock']);

export interface DiscoveredNextCacheTarget {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly nextDirPath: string;
  readonly appDirPath: string;
  readonly kind: DevStandNextCacheKind;
  readonly identity: DevStandNextCacheIdentity;
  readonly preRefusal: Extract<
    DevStandNextCacheEntryRefusal,
    'symlink' | 'not-a-directory' | 'cross-filesystem'
  > | null;
}

export function identityOfStats(stats: Stats): DevStandNextCacheIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

function preRefusalOf(
  stats: Stats,
  rootDev: number,
): DiscoveredNextCacheTarget['preRefusal'] {
  if (stats.isSymbolicLink()) return 'symlink';
  if (!stats.isDirectory()) return 'not-a-directory';
  if (stats.dev !== rootDev) return 'cross-filesystem';
  return null;
}

/** The sorted names in a directory, or `null` for one that is gone or closed to this account. */
async function namesIn(directory: string): Promise<string[] | null> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (isMissing(error)) return null;
    const code = errnoCodeOf(error);
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') return null;
    throw error;
  }
}

const isLeftover = (name: string): boolean =>
  name.startsWith(DEV_STAND_NEXT_CACHE_REMOVING_PREFIX);

interface Place {
  readonly root: string;
  readonly rootDev: number;
  readonly appDirPath: string;
}

async function targetAt(
  place: Place,
  absolutePath: string,
  nextDirPath: string,
  kind: DevStandNextCacheKind,
): Promise<DiscoveredNextCacheTarget[]> {
  const stats = await lstatOrNull(absolutePath);
  if (stats === null) return [];
  return [
    {
      relativePath: path.relative(place.root, absolutePath).split(path.sep).join('/'),
      absolutePath,
      nextDirPath,
      appDirPath: place.appDirPath,
      kind,
      identity: identityOfStats(stats),
      preRefusal: preRefusalOf(stats, place.rootDev),
    },
  ];
}

/**
 * What Next.js left in `directory`, or `null` when Next.js did not write it. `.next` is known by
 * its name; any other directory only by the files Next.js alone writes, so the `dist` of a plain
 * build is never one.
 */
async function nextOutputIn(
  place: Place,
  directory: string,
): Promise<DiscoveredNextCacheTarget[] | null> {
  const named = path.basename(directory) === DEFAULT_NEXT_DIRECTORY;
  const stats = await lstatOrNull(directory);
  if (stats === null) return named ? [] : null;
  const refusal = preRefusalOf(stats, place.rootDev);
  if (refusal !== null) {
    if (!named) return null;
    return refusal === 'symlink' ? targetAt(place, directory, directory, 'next-dev') : [];
  }
  const names = await namesIn(directory);
  if (names === null) return named ? [] : null;
  const holds = new Set(names);
  const devNames = !named && holds.has('dev') ? await namesIn(`${directory}/dev`) : null;
  const dev = named || NEXT_DEV_FILES.every((file) => devNames?.includes(file) === true);
  const built = named
    ? names.some((name) => !NOT_A_BUILD.has(name) && !isLeftover(name))
    : NEXT_BUILD_FILES.every((file) => holds.has(file));
  if (!dev && !built && !names.some(isLeftover)) return null;

  const found: DiscoveredNextCacheTarget[] = [];
  if (built) found.push(...(await targetAt(place, directory, directory, 'next-build')));
  for (const name of names) {
    const kind = isLeftover(name)
      ? 'interrupted-removal'
      : name === 'dev' && dev
        ? 'next-dev'
        : name === 'diagnostics' && (dev || built)
          ? 'next-diagnostics'
          : null;
    if (kind === null) continue;
    found.push(...(await targetAt(place, path.join(directory, name), directory, kind)));
  }
  return found;
}

/**
 * The output directory `next-env.d.ts` names below the application, when it lies deeper than one
 * level (`build/web`). A directory right in the application is found without it.
 */
async function deeperNextDirectory(place: Place): Promise<string | null> {
  const file = path.join(place.appDirPath, 'next-env.d.ts');
  const stats = await lstatOrNull(file);
  if (stats === null || !stats.isFile() || stats.size > MAX_NEXT_ENV_BYTES) return null;
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error) || errnoCodeOf(error) === 'EACCES') return null;
    throw error;
  }
  const segments = NEXT_ENV_TYPES.exec(text)?.[1]?.split('/') ?? [];
  if (segments.length < 2 || segments.some((part) => part === '' || /^\.\.?$/.test(part)))
    return null;
  let current = place.appDirPath;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    const parent = await lstatOrNull(current);
    if (parent === null || preRefusalOf(parent, place.rootDev) !== null) return null;
  }
  return path.join(current, segments.at(-1) ?? '');
}

/** The Next.js output of the application in `directory`, by the directory that holds it. */
async function nextOutputOfApplication(
  place: Place,
  names: readonly string[],
): Promise<Map<string, DiscoveredNextCacheTarget[]>> {
  const found = new Map<string, DiscoveredNextCacheTarget[]>();
  const application = names.some((name) => NEXT_CONFIG_FILE.test(name));
  for (const name of names) {
    const absolute = path.join(place.appDirPath, name);
    if (isLeftover(name)) {
      found.set(
        absolute,
        await targetAt(place, absolute, absolute, 'interrupted-removal'),
      );
      continue;
    }
    if (name !== DEFAULT_NEXT_DIRECTORY && !application) continue;
    if (name === 'node_modules' || name === '.git') continue;
    const output = await nextOutputIn(place, absolute);
    if (output !== null) found.set(absolute, output);
  }
  const deeper = application ? await deeperNextDirectory(place) : null;
  if (deeper !== null) {
    for (const name of (await namesIn(path.dirname(deeper)))?.filter(isLeftover) ?? []) {
      const absolute = path.join(path.dirname(deeper), name);
      found.set(
        absolute,
        await targetAt(place, absolute, absolute, 'interrupted-removal'),
      );
    }
    const output = await nextOutputIn(place, deeper);
    if (output !== null) found.set(deeper, output);
  }
  return found;
}

/**
 * Discovers what Next.js left under a stand's `projectRoot`, in whatever directory `distDir` puts
 * it: the development cache, diagnostics, a build with its cache, and removals that were
 * interrupted. Follows no symlink and crosses no filesystem boundary.
 */
export async function discoverNextCacheTargets(
  projectRoot: string,
): Promise<DiscoveredNextCacheTarget[]> {
  const rootStats = await lstatOrNull(projectRoot);
  if (rootStats === null || rootStats.isSymbolicLink() || !rootStats.isDirectory())
    return [];
  const root = await realpath(projectRoot).catch(() =>
    // tolerates: root that vanished or cannot resolve falls back to the declared path.
    path.resolve(projectRoot),
  );
  const found: DiscoveredNextCacheTarget[] = [];
  const queue: Array<{ directory: string; depth: number }> = [
    { directory: root, depth: 0 },
  ];
  let visited = 0;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    visited += 1;
    if (visited > MAX_DIRECTORIES_VISITED) break;
    const names = await namesIn(next.directory);
    if (names === null) continue;
    const output = await nextOutputOfApplication(
      { root, rootDev: rootStats.dev, appDirPath: next.directory },
      names,
    );
    for (const targets of output.values()) found.push(...targets);
    if (next.depth >= MAX_NEXT_SEARCH_DEPTH) continue;
    for (const name of names) {
      const absolute = path.join(next.directory, name);
      if (name.startsWith('.') || SKIPPED_SEARCH_DIRS.has(name) || output.has(absolute))
        continue;
      const stats = await lstat(absolute).catch((error: unknown) => {
        // tolerates: an entry that vanished between the listing and the look holds nothing.
        if (isMissing(error)) return null;
        throw error;
      });
      if (stats === null || preRefusalOf(stats, rootStats.dev) !== null) continue;
      queue.push({ directory: absolute, depth: next.depth + 1 });
    }
  }
  return found.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}
