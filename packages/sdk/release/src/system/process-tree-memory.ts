import { readTextOrNull } from '../../../src/fs-presence.ts';
import { listProcessIds, procStatParent, procStatusResidentBytes } from './proc-fs.ts';

/*
 * The memory of a process and everything below it, read from `/proc`. Shared by the shard sampler
 * of `--shards auto` and the compiler places, which both weigh what a process started.
 */

/** Every process and its parent, as `/proc` holds them now; a process gone while read is left out. */
async function processParents(): Promise<Map<number, number>> {
  const parents = new Map<number, number>();
  for (const pid of await listProcessIds()) {
    const stat = await readTextOrNull(`/proc/${pid}/stat`);
    const parent = stat === null ? Number.NaN : Number(procStatParent(stat));
    if (Number.isSafeInteger(parent)) parents.set(Number(pid), parent);
  }
  return parents;
}

/** The processes whose parent is `parent`. */
export async function childProcessIds(parent: number): Promise<number[]> {
  const children: number[] = [];
  for (const [pid, of] of await processParents()) if (of === parent) children.push(pid);
  return children;
}

/**
 * The resident memory of each of `roots` and every process below it, summed per root, in bytes.
 * The tree is followed by parent, not by process group: a test starts its children in groups of
 * their own, and a group sum would leave out the install or compiler that weighs the most.
 */
export async function processTreeResidentBytes(
  roots: ReadonlySet<number>,
): Promise<Map<number, number>> {
  const parents = await processParents();
  const rootOf = (pid: number): number | null => {
    for (
      let current: number | undefined = pid, hops = 0;
      current !== undefined && hops < 4096;
      hops++
    ) {
      if (roots.has(current)) return current;
      current = parents.get(current);
    }
    return null;
  };
  const sums = new Map<number, number>();
  for (const pid of parents.keys()) {
    const root = rootOf(pid);
    if (root === null) continue;
    const status = await readTextOrNull(`/proc/${pid}/status`);
    const resident = status === null ? null : procStatusResidentBytes(status);
    if (resident !== null) sums.set(root, (sums.get(root) ?? 0) + resident);
  }
  return sums;
}
