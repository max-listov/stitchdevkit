import { link, mkdir, readdir, readlink, symlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * A second tree of the same files, each a hard link to its original, so it takes no space of its
 * own: an installed package is tens of megabytes, and the tests of a run share one scratch limit.
 *
 * It is for a tree whose files are read, removed or replaced whole. A write into a file in place
 * changes the original too; such a test copies.
 */
export async function linkedCopy(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)];
    if (entry.isDirectory()) await linkedCopy(source, target);
    else if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
    else await link(source, target);
  }
}
