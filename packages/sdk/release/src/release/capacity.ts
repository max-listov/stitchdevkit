import { statfs } from 'node:fs/promises';

interface ReleaseCapacity {
  totalBytes: number;
  freeBytes: number;
}

/**
 * What the disk has, measured where the bytes live.
 *
 * Production asks the filesystem, and must: retention exists to keep a real
 * disk from filling, and a plan made against an imagined disk protects nothing.
 *
 * A suite is the other case. A test that asserts what the planner decides has
 * no business depending on how full somebody else's machine happens to be — an
 * unrelated project filling `/tmp` turned `completed` into
 * `insufficient-headroom` and `blocked-pins`, and the assertion each test was
 * making was lost either way. A gate that reddens from a neighbour's disk
 * teaches re-running instead of reading. So the pressure a test reasons about
 * is the pressure it states, and the tests that want a full disk say so.
 */
export async function measureFilesystemCapacity(root: string): Promise<ReleaseCapacity> {
  const filesystem = await statfs(root);
  const totalBytes = filesystem.blocks * filesystem.bsize;
  const freeBytes = filesystem.bavail * filesystem.bsize;
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(freeBytes)) {
    throw new Error('Filesystem capacity exceeds safe retention accounting range');
  }
  return { totalBytes, freeBytes };
}

let measure: (root: string) => Promise<ReleaseCapacity> = measureFilesystemCapacity;

/** Every retention decision in this program reads its capacity through here. */
export async function measureReleaseCapacity(root: string): Promise<ReleaseCapacity> {
  return await measure(root);
}

/**
 * State the capacity retention should reason about, or `null` to ask the disk
 * again. A harness states it once, or as a reading that follows what the run
 * removes; production never calls this.
 */
export function overrideReleaseCapacity(
  capacity: ReleaseCapacity | (() => Promise<ReleaseCapacity>) | null,
): void {
  measure =
    capacity === null
      ? measureFilesystemCapacity
      : typeof capacity === 'function'
        ? capacity
        : async () => capacity;
}
