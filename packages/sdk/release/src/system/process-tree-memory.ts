import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { listProcessIds, procStatParent, procStatusResidentBytes } from './proc-fs.ts';

/*
 * The memory of a process and everything below it, read from `/proc` on Linux and from `ps` on
 * macOS (`darwin`). Shared by the shard sampler of `--shards auto` and the compiler places, which
 * both weigh what a process started.
 */

const PS_TIMEOUT_MS = 2_000;
const PS_MAX_BYTES = 4 * 1024 * 1024;
const KIB = 1_024;

interface ProcessTreeMemoryOptions {
  /** Only what the roots started: the roots themselves are left out of their sums. */
  readonly below?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly readPsTable?: () => Promise<string>;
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

/** Whether this platform has a supported process-tree RSS sampler (`linux` `/proc` or `darwin` `ps`). */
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

/** Read one bounded snapshot of `(pid, ppid, rss KiB)` via `ps` on macOS. */
async function readPsProcessTable(): Promise<string> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axo', 'pid=,ppid=,rss='],
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_MAX_BYTES } },
    timeoutMs: PS_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    throw new Error(`ps exited ${outcome.exitCode ?? outcome.signal}`);
  }
  return commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
}

function parsePsProcessTable(table: string): {
  parents: Map<number, number>;
  residentBytes: Map<number, number>;
} {
  const parents = new Map<number, number>();
  const residentBytes = new Map<number, number>();
  for (const line of table.split('\n')) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const rssKib = Number(parts[2]);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0
    ) {
      continue;
    }
    parents.set(pid, ppid);
    if (Number.isFinite(rssKib) && rssKib >= 0) {
      residentBytes.set(pid, Math.round(rssKib) * KIB);
    }
  }
  return { parents, residentBytes };
}

function rootOfProcess(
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
      : parsePsProcessTable(await readPsProcessTable()).parents;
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
      : parsePsProcessTable(await (options?.readPsTable ?? readPsProcessTable)()).parents;
  const children: number[] = [];
  for (const [pid, of] of parents) if (of === parent) children.push(pid);
  return children;
}

/**
 * The resident memory of each of `roots` and every process below it, summed per root, in bytes.
 * The tree is followed by parent, not by process group: a test starts its children in groups of
 * their own, and a group sum would leave out the install or compiler that weighs the most.
 */
export async function processTreeResidentBytes(
  roots: ReadonlySet<number>,
  options?: ProcessTreeMemoryOptions,
): Promise<Map<number, number>> {
  const platform = options?.platform ?? process.platform;
  if (!isProcessTreeMemorySupported(platform)) return new Map();
  if (platform === 'darwin') {
    const { parents, residentBytes } = parsePsProcessTable(
      await (options?.readPsTable ?? readPsProcessTable)(),
    );
    const sums = new Map<number, number>();
    for (const pid of parents.keys()) {
      const root = rootOfProcess(pid, roots, parents);
      if (root === null || (options?.below && root === pid)) continue;
      const resident = residentBytes.get(pid);
      if (resident !== undefined) sums.set(root, (sums.get(root) ?? 0) + resident);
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
