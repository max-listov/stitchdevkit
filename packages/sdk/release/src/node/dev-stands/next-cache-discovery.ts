import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import type { DevStandNextCacheIdentity } from './next-cache-schema.ts';

const NS_PER_MS = 1_000_000n;
const NS_PER_SECOND = 1_000_000_000n;

export interface ProcessLivenessSample {
  readonly cwd: string;
  readonly exe: string | null;
  readonly fds: readonly string[];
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

/**
 * Measures allocated bytes and the latest write (nanosecond precision) without following symlinks.
 * Reads do not count: a search, a copy or a backup over the tree reads every file, and under
 * `relatime` that made the cache of a stand stopped days ago look used a moment ago.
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
 * Checks whether any live process references the cache target, its enclosing Next.js directory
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
