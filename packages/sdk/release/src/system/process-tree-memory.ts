import { readTextOrNull } from '../../../src/fs-presence.ts';
import { listProcessIds, procStatParent, procStatusResidentBytes } from './proc-fs.ts';
import { type ProcessTable, readProcessTable } from './process-table.ts';

/*
 * The memory of a process and everything below it, read from `/proc` on Linux and from the
 * process table on macOS (`process-table.ts`). Shared by the shard sampler of `--shards auto` and the compiler places, which
 * both weigh what a process started.
 */

interface ProcessTreeMemoryOptions {
  /** Only what the roots started: the roots themselves are left out of their sums. */
  readonly below?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly readTable?: () => Promise<ProcessTable>;
  readonly listPids?: () => Promise<readonly string[]>;
  readonly readProcFile?: (file: string) => Promise<string | null>;
}

/** Whether a Linux `/proc/<pid>/*` read failed because the process exited between open() and read(). */
function isProcessGone(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ESRCH';
}

async function readProcTextOrNull(
  file: string,
  read: (target: string) => Promise<string | null> = readTextOrNull,
): Promise<string | null> {
  try {
    return await read(file);
  } catch (error) {
    if (isProcessGone(error)) return null;
    throw error;
  }
}

/** Whether this platform has a supported process-tree RSS sampler (`linux` and `darwin`). */
export function isProcessTreeMemorySupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'linux' || platform === 'darwin';
}

/** Every process and its parent, as Linux `/proc` holds them now; a process gone while read is left out. */
async function linuxProcessParents(
  options?: Pick<ProcessTreeMemoryOptions, 'listPids' | 'readProcFile'>,
): Promise<Map<number, number>> {
  const parents = new Map<number, number>();
  const pids = await (options?.listPids ?? listProcessIds)();
  for (const pid of pids) {
    const stat = await readProcTextOrNull(`/proc/${pid}/stat`, options?.readProcFile);
    const parent = stat === null ? Number.NaN : Number(procStatParent(stat));
    if (Number.isSafeInteger(parent)) parents.set(Number(pid), parent);
  }
  return parents;
}

const parentsOf = (table: ProcessTable): Map<number, number> =>
  new Map([...table.values()].map(({ pid, parent }) => [pid, parent]));

/** The one of `roots` this process stands below, or is. */
export function rootOfProcess(
  pid: number,
  roots: ReadonlySet<number>,
  parents: ReadonlyMap<number, number>,
): number | null {
  for (
    let current: number | undefined = pid, hops = 0;
    current !== undefined && hops < 4096;
    hops++
  ) {
    if (roots.has(current)) return current;
    current = parents.get(current);
  }
  return null;
}

/** Those of `pids` that `root` started, itself among them, directly or through others. */
export async function processesUnder(
  root: number,
  pids: readonly number[],
): Promise<Set<number>> {
  if (!isProcessTreeMemorySupported()) return new Set();
  const parents =
    process.platform === 'linux'
      ? await linuxProcessParents()
      : parentsOf(await readProcessTable());
  const roots = new Set([root]);
  return new Set(pids.filter((pid) => rootOfProcess(pid, roots, parents) !== null));
}

/** The processes whose parent is `parent`. */
export async function childProcessIds(
  parent: number,
  options?: ProcessTreeMemoryOptions,
): Promise<number[]> {
  const platform = options?.platform ?? process.platform;
  if (!isProcessTreeMemorySupported(platform)) return [];
  const parents =
    platform === 'linux'
      ? await linuxProcessParents(options)
      : parentsOf(await (options?.readTable ?? readProcessTable)());
  const children: number[] = [];
  for (const [pid, of] of parents) if (of === parent) children.push(pid);
  return children;
}

/**
 * The memory of each of `roots` and every process below it, summed per root, in bytes: what is resident on Linux, and
 * the footprint on macOS.
 * The tree is followed by parent, not by process group: a test starts its children in groups of
 * their own, and a group sum would leave out the install or compiler that weighs the most.
 */
export async function processTreeMemoryBytes(
  roots: ReadonlySet<number>,
  options?: ProcessTreeMemoryOptions,
): Promise<Map<number, number>> {
  const platform = options?.platform ?? process.platform;
  if (!isProcessTreeMemorySupported(platform)) return new Map();
  if (platform === 'darwin') {
    const table = await (options?.readTable ?? readProcessTable)();
    const parents = parentsOf(table);
    const sums = new Map<number, number>();
    for (const pid of parents.keys()) {
      const root = rootOfProcess(pid, roots, parents);
      if (root === null || (options?.below && root === pid)) continue;
      const bytes = table.get(pid)?.memoryBytes ?? null;
      if (bytes !== null) sums.set(root, (sums.get(root) ?? 0) + bytes);
    }
    return sums;
  }
  const parents = await linuxProcessParents(options);
  const sums = new Map<number, number>();
  for (const pid of parents.keys()) {
    const root = rootOfProcess(pid, roots, parents);
    if (root === null || (options?.below && root === pid)) continue;
    const status = await readProcTextOrNull(`/proc/${pid}/status`, options?.readProcFile);
    const resident = status === null ? null : procStatusResidentBytes(status);
    if (resident !== null) sums.set(root, (sums.get(root) ?? 0) + resident);
  }
  return sums;
}
