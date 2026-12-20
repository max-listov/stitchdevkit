import type { Stats } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import {
  DEV_STAND_NEXT_CACHE_REMOVING_PREFIX,
  type DevStandNextCacheEntryRefusal,
  type DevStandNextCacheIdentity,
  type DevStandNextCacheKind,
} from './next-cache-schema.ts';

const MAX_NEXT_SEARCH_DEPTH = 4;
const MAX_DIRECTORIES_VISITED = 2_048;
const NS_PER_MS = 1_000_000n;
const NS_PER_SECOND = 1_000_000_000n;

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

export interface ProcessLivenessSample {
  readonly cwd: string;
  readonly exe: string | null;
  readonly fds: readonly string[];
}

export function identityOfStats(stats: Stats): DevStandNextCacheIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

export function sameCacheIdentity(
  left: DevStandNextCacheIdentity,
  right: DevStandNextCacheIdentity,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function instantOfNs(ns: bigint): string {
  const seconds = new Date(Number((ns / NS_PER_SECOND) * 1000n))
    .toISOString()
    .slice(0, 19);
  return `${seconds}.${(ns % NS_PER_SECOND).toString().padStart(9, '0')}Z`;
}

export function nsOfInstant(instant: string): bigint {
  const match = /^(.+?)(?:\.(\d+))?Z$/.exec(instant);
  if (!match?.[1]) throw new Error(`not a UTC instant: ${instant}`);
  const fraction = (match[2] ?? '').slice(0, 9).padEnd(9, '0');
  return BigInt(Date.parse(`${match[1]}Z`)) * NS_PER_MS + BigInt(fraction);
}

export function isExpiredAt(
  nowMs: number,
  lastUsedNs: bigint,
  maxAgeMs: number,
): boolean {
  return BigInt(nowMs) * NS_PER_MS - lastUsedNs >= BigInt(maxAgeMs) * NS_PER_MS;
}

function classifyNextChildKind(name: string): DevStandNextCacheKind | null {
  if (name === 'dev') return 'next-dev';
  if (name === 'diagnostics') return 'next-diagnostics';
  if (name.startsWith(DEV_STAND_NEXT_CACHE_REMOVING_PREFIX)) return 'interrupted-removal';
  return null;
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

/**
 * Discovers `.next/dev`, `.next/diagnostics`, and interrupted staging removals under a stand's
 * `projectRoot` without following symlinks or crossing filesystem boundaries.
 */
export async function discoverNextCacheTargets(
  projectRoot: string,
): Promise<DiscoveredNextCacheTarget[]> {
  let rootStats: Stats;
  try {
    rootStats = await lstat(projectRoot);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return [];

  const canonicalRoot = await realpath(projectRoot).catch(() =>
    // tolerates: root that vanished or cannot resolve falls back to the declared path.
    path.resolve(projectRoot),
  );
  const found: DiscoveredNextCacheTarget[] = [];
  const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: canonicalRoot, relDir: '', depth: 0 },
  ];
  let visited = 0;

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    visited += 1;
    if (visited > MAX_DIRECTORIES_VISITED) break;
    let names: string[];
    try {
      names = (await readdir(next.absDir)).sort();
    } catch (error) {
      if (isMissing(error)) continue;
      const code = errnoCodeOf(error);
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') continue;
      throw error;
    }

    for (const name of names) {
      const childAbs = path.join(next.absDir, name);
      const childRel = next.relDir === '' ? name : `${next.relDir}/${name}`;
      if (name === '.next') {
        let nextStats: Stats;
        try {
          nextStats = await lstat(childAbs);
        } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        const nextPreRefusal = preRefusalOf(nextStats, rootStats.dev);
        if (nextPreRefusal !== null) {
          if (nextPreRefusal === 'symlink') {
            found.push({
              relativePath: childRel,
              absolutePath: childAbs,
              nextDirPath: childAbs,
              appDirPath: next.absDir,
              kind: 'next-dev',
              identity: identityOfStats(nextStats),
              preRefusal: 'symlink',
            });
          }
          continue;
        }
        let nextChildren: string[];
        try {
          nextChildren = (await readdir(childAbs)).sort();
        } catch (error) {
          if (isMissing(error)) continue;
          const code = errnoCodeOf(error);
          if (code === 'EACCES' || code === 'EPERM') continue;
          throw error;
        }
        for (const leaf of nextChildren) {
          const kind = classifyNextChildKind(leaf);
          if (kind === null) continue;
          const leafAbs = path.join(childAbs, leaf);
          let leafStats: Stats;
          try {
            leafStats = await lstat(leafAbs);
          } catch (error) {
            if (isMissing(error)) continue;
            throw error;
          }
          found.push({
            relativePath: `${childRel}/${leaf}`,
            absolutePath: leafAbs,
            nextDirPath: childAbs,
            appDirPath: next.absDir,
            kind,
            identity: identityOfStats(leafStats),
            preRefusal: preRefusalOf(leafStats, rootStats.dev),
          });
        }
        continue;
      }

      if (next.depth >= MAX_NEXT_SEARCH_DEPTH) continue;
      if (name.startsWith('.') || SKIPPED_SEARCH_DIRS.has(name)) continue;
      let childStats: Stats;
      try {
        childStats = await lstat(childAbs);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      if (
        childStats.isSymbolicLink() ||
        !childStats.isDirectory() ||
        childStats.dev !== rootStats.dev
      )
        continue;
      queue.push({ absDir: childAbs, relDir: childRel, depth: next.depth + 1 });
    }
  }

  return found.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/**
 * Measures allocated bytes and latest modification/access time (nanosecond precision) without
 * following symlinks. Files count both mtime and atime; directories count only mtime so walking
 * the tree under `relatime` never resets its own age.
 */
export async function measureNextCacheTree(
  root: string,
): Promise<{ lastUsedNs: bigint; bytes: number }> {
  let lastUsedNs = 0n;
  let bytes = 0;
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const stats = await lstat(next, { bigint: true });
    bytes += Number(stats.blocks) * 512;
    if (stats.mtimeNs > lastUsedNs) lastUsedNs = stats.mtimeNs;
    if (stats.isFile() && stats.atimeNs > lastUsedNs) lastUsedNs = stats.atimeNs;
    if (stats.isDirectory()) {
      for (const name of await readdir(next)) pending.push(path.join(next, name));
    }
  }
  return { lastUsedNs, bytes };
}

async function parentPidOf(procRoot: string, pid: number): Promise<number | null> {
  try {
    const status = await readFile(path.join(procRoot, String(pid), 'status'), 'utf8');
    const parent = Number.parseInt(/^PPid:\s*(\d+)$/m.exec(status)?.[1] ?? '', 10);
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  } catch (error) {
    if (isMissing(error) || errnoCodeOf(error) === 'ESRCH') return null;
    throw error;
  }
}

async function ownAncestry(procRoot: string): Promise<Set<number>> {
  const own = new Set<number>();
  let pid: number | null = process.pid;
  while (pid !== null && !own.has(pid)) {
    own.add(pid);
    pid = await parentPidOf(procRoot, pid);
  }
  return own;
}

function vanishedReadlink(error: unknown): string {
  if (isMissing(error) || errnoCodeOf(error) === 'ESRCH') return '';
  throw error;
}

/**
 * Reads `cwd`, `exe`, and open `fd` links for every process other than this process and its
 * ancestors from procfs. Returns `null` (fail-closed) on non-Linux hosts or when any other
 * process's procfs entries cannot be read (`EACCES`/`EPERM`).
 */
export async function readProcfsLivenessPaths(
  procRoot = '/proc',
): Promise<ProcessLivenessSample[] | null> {
  if (process.platform !== 'linux' && procRoot === '/proc') return null;
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (isMissing(error) || code === 'EACCES' || code === 'EPERM') return null;
    throw error;
  }
  const own = await ownAncestry(procRoot);
  const samples: ProcessLivenessSample[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (own.has(pid)) continue;
    const procDir = path.join(procRoot, entry);
    try {
      const cwd = await readlink(path.join(procDir, 'cwd'));
      const exe = await readlink(path.join(procDir, 'exe')).catch((error: unknown) => {
        // tolerates: kernel threads and exiting processes have no readable exe link.
        if (isMissing(error) || errnoCodeOf(error) === 'ESRCH') return null;
        throw error;
      });
      const fdEntries = await readdir(path.join(procDir, 'fd'));
      const fds: string[] = [];
      for (const fd of fdEntries) {
        const linked = await readlink(path.join(procDir, 'fd', fd)).catch(
          vanishedReadlink,
        );
        if (linked !== '') fds.push(linked);
      }
      samples.push({ cwd, exe, fds });
    } catch (error) {
      const code = errnoCodeOf(error);
      if (isMissing(error) || code === 'ESRCH') continue;
      if (code === 'EACCES' || code === 'EPERM') return null;
      throw error;
    }
  }
  return samples;
}

function pathWithin(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(`${ancestor}${path.sep}`);
}

/**
 * Checks whether any live process references the cache target, its enclosing `.next` directory
 * (via `cwd`, `exe`, or open `fd`), or runs directly inside the owning app directory (`cwd`/`exe`).
 */
export function evaluateNextCacheLiveness(input: {
  targetPath: string;
  nextDirPath: string;
  appDirPath: string;
  samples: readonly ProcessLivenessSample[] | null;
}): 'idle' | 'live' | 'liveness-unmeasurable' {
  if (input.samples === null) return 'liveness-unmeasurable';
  for (const sample of input.samples) {
    if (
      pathWithin(sample.cwd, input.nextDirPath) ||
      pathWithin(sample.cwd, input.appDirPath)
    )
      return 'live';
    if (
      sample.exe !== null &&
      (pathWithin(sample.exe, input.nextDirPath) ||
        pathWithin(sample.exe, input.appDirPath))
    )
      return 'live';
    if (
      sample.fds.some(
        (fd) => pathWithin(fd, input.targetPath) || pathWithin(fd, input.nextDirPath),
      )
    )
      return 'live';
  }
  return 'idle';
}
