import { readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { DevStandError } from './errors.ts';

/** One process working in a tree: its id and the name the kernel gives it. */
interface TreeProcess {
  readonly pid: number;
  readonly command: string;
}

const errorCode = (error: unknown): string | null =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;

/** A process that ended between the listing and the read, which works in no tree any more. */
const ended = (error: unknown): boolean =>
  isMissing(error) || errorCode(error) === 'ESRCH';

/** The parent of `pid` from its status, or `null` when it has ended or names none. */
async function parentOf(procRoot: string, pid: number): Promise<number | null> {
  try {
    const status = await readFile(path.join(procRoot, String(pid), 'status'), 'utf8');
    const parent = Number.parseInt(/^PPid:\s*(\d+)$/m.exec(status)?.[1] ?? '', 10);
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  } catch (error) {
    if (ended(error)) return null;
    throw error;
  }
}

/**
 * This process and the ones that started it: a person who parks a checkout from a shell inside it
 * does not hold the park with that shell.
 */
async function ownAncestry(procRoot: string): Promise<Set<number>> {
  const own = new Set<number>();
  let pid: number | null = process.pid;
  while (pid !== null && !own.has(pid)) {
    own.add(pid);
    pid = await parentOf(procRoot, pid);
  }
  return own;
}

/** The unit a process runs in, from the last segment of its cgroup v2 path; `null` outside one. */
async function unitOf(procRoot: string, pid: number): Promise<string | null> {
  const cgroup = await readFile(path.join(procRoot, String(pid), 'cgroup'), 'utf8');
  const unified = /^0::(.*)$/m.exec(cgroup)?.[1];
  if (unified === undefined) return null;
  const leaf = path.posix.basename(unified);
  return leaf.endsWith('.service') ? leaf : null;
}

/** Whether `pid` is one of `roots` or descends from one. */
async function descendsFrom(
  procRoot: string,
  pid: number,
  roots: ReadonlySet<number>,
): Promise<boolean> {
  const seen = new Set<number>();
  for (let current: number | null = pid; current !== null && !seen.has(current); ) {
    if (roots.has(current)) return true;
    seen.add(current);
    current = await parentOf(procRoot, current);
  }
  return false;
}

/**
 * The processes whose working directory or executable is the tree's root or below it, other than this process
 * and its ancestors and a stand's own roles, which a park stops: the processes of `excludedUnits`
 * and `excludedPids` (the roles' main processes) with their descendants.
 *
 * Parking deletes files from the tree, so a process working in it holds the park whoever started
 * it: an agent's shell, a dev server run by hand, an editor's language server. A process the node
 * cannot read is refused, never passed over (`activity-unavailable`), as a run of unknown
 * directory is.
 */
export async function processesInTree(input: {
  root: string;
  excludedUnits?: ReadonlySet<string>;
  excludedPids?: ReadonlySet<number>;
  /** Where processes are read (`/proc`); a test names its own. */
  procRoot?: string;
}): Promise<TreeProcess[]> {
  const procRoot = input.procRoot ?? '/proc';
  // tolerates: a root that no longer resolves is compared as given.
  const root = await realpath(input.root).catch(() => path.resolve(input.root));
  let names: string[];
  try {
    names = await readdir(procRoot);
  } catch (error) {
    throw new DevStandError(
      'activity-unavailable',
      `processes cannot be listed from ${procRoot} (${errorCode(error) ?? String(error)}); parking refused fail-closed`,
    );
  }
  const own = await ownAncestry(procRoot);
  const found: TreeProcess[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (own.has(pid)) continue;
    try {
      const inTree = (file: string) => file === root || file.startsWith(`${root}/`);
      const cwd = await readlink(path.join(procRoot, name, 'cwd'));
      /* A program run from the tree works in it wherever its working directory is. */
      const exe = await readlink(path.join(procRoot, name, 'exe')).catch(
        (error: unknown) => {
          // tolerates: a kernel thread has no executable, and one that ended has none any more.
          if (isMissing(error)) return null;
          throw error;
        },
      );
      if (!inTree(cwd) && (exe === null || !inTree(exe))) continue;
      const unit = await unitOf(procRoot, pid);
      if (unit !== null && input.excludedUnits?.has(unit)) continue;
      if (
        input.excludedPids !== undefined &&
        input.excludedPids.size > 0 &&
        (await descendsFrom(procRoot, pid, input.excludedPids))
      )
        continue;
      const command = (await readFile(path.join(procRoot, name, 'comm'), 'utf8')).trim();
      found.push({ pid, command });
    } catch (error) {
      if (ended(error)) continue;
      throw new DevStandError(
        'activity-unavailable',
        `the directory of process ${pid} cannot be read (${errorCode(error) ?? String(error)}); parking refused fail-closed`,
      );
    }
  }
  return found.sort((left, right) => left.pid - right.pid);
}

/** Refuses a park while a process works in the tree, naming the processes. */
export function refuseProcessesInTree(
  root: string,
  processes: readonly TreeProcess[],
): void {
  if (processes.length === 0) return;
  const named = processes
    .slice(0, 5)
    .map((entry) => `${entry.command} (pid ${entry.pid})`)
    .join(', ');
  throw new DevStandError(
    'stand-active-run',
    `${processes.length} process(es) work in ${root}: ${named}${processes.length > 5 ? ', …' : ''}; parking refused`,
  );
}
