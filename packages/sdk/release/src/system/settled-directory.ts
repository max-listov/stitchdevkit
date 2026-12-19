import { lstat } from 'node:fs/promises';

/** How long after its last change a directory's timestamp is trusted to move on the next one. */
const SETTLED_DIRECTORY_MS = 1_000n;

/**
 * What a directory holds, as its own timestamps say, or `null` while that cannot be trusted.
 *
 * A file renamed into a directory or unlinked from it moves the directory's `mtime` and `ctime`,
 * so the same fingerprint means the same names. A timestamp is taken from a coarse clock, though,
 * and two changes inside one tick read the same: a directory changed within the last second is
 * not fingerprinted, and its reader lists it again. Not a directory, or not readable: `null`.
 */
export async function settledDirectoryFingerprint(
  directory: string,
  nowMs: number,
): Promise<string | null> {
  try {
    const stats = await lstat(directory, { bigint: true });
    if (!stats.isDirectory()) return null;
    if (BigInt(Math.trunc(nowMs)) - stats.mtimeMs < SETTLED_DIRECTORY_MS) return null;
    return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
  } catch {
    // tolerates: a directory that cannot be read is not fingerprinted; its reader reads it and answers as before.
    return null;
  }
}
