import { readFile } from 'node:fs/promises';
import { DevStandError } from './errors.ts';

/**
 * Where something is mounted in this process's namespace, or `null` on a platform whose kernel
 * keeps no such list for a process to read.
 */
export type MountPointReader = () => Promise<readonly string[] | null>;

/** The kernel writes a space, a tab, a newline and a backslash in a mount point as `\ooo`. */
function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/** The mount points named by `/proc/self/mountinfo`: the fifth field of every line. */
export function parseMountPoints(mountinfo: string): string[] {
  const points: string[] = [];
  for (const line of mountinfo.split('\n')) {
    if (line.trim() === '') continue;
    const point = line.split(' ')[4];
    if (point === undefined || !point.startsWith('/'))
      throw new DevStandError(
        'recoverable-path-cross-filesystem',
        'the mount table of this process has a line without a mount point',
      );
    points.push(unescapeMountField(point));
  }
  return points;
}

/**
 * The mount points this process can see.
 *
 * A device number tells one filesystem from another, and a bind mount of a directory of the same
 * filesystem has the device number of everything around it. Only the mount table says that a
 * directory inside a tree is the root of something mounted there. A table that cannot be read on
 * Linux is a refusal: nothing is removed from a tree whose mounts are unknown.
 */
export const readMountPoints: MountPointReader = async () => {
  if (process.platform !== 'linux') return null;
  try {
    return parseMountPoints(await readFile('/proc/self/mountinfo', 'utf8'));
  } catch (cause) {
    if (cause instanceof DevStandError) throw cause;
    throw new DevStandError(
      'recoverable-path-cross-filesystem',
      'the mount table of this process cannot be read',
      { cause },
    );
  }
};
