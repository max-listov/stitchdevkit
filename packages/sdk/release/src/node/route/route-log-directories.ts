import type { Stats } from 'node:fs';
import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../../../src/fs-presence.ts';

/**
 * Whether the writer account may search a directory, proven by its owner or other bits.
 *
 * Group membership of the writer is not something the node declares — `writerGid` is the group the
 * files carry for their readers, not a group the writer belongs to — so a directory that grants search
 * only through its group is not proven searchable.
 */
function writerMaySearch(metadata: Stats, uid: number): boolean {
  if (uid === 0) return true;
  return metadata.uid === uid
    ? (metadata.mode & 0o100) !== 0
    : (metadata.mode & 0o001) !== 0;
}

function ancestorsOf(directory: string): string[] {
  const chain: string[] = [];
  for (let at = directory; ; at = path.dirname(at)) {
    chain.push(at);
    if (path.dirname(at) === at) return chain.reverse();
  }
}

/**
 * Lets the writer reach a project log on its own, which is what a reopen asks of it.
 *
 * nginx opens its logs as root when it starts and hands the descriptors to its workers, so a log
 * directory nobody but root may enter serves for as long as nothing reopens. A rotation asks the
 * workers to open the file again, as the worker account, and a directory they cannot search leaves
 * them writing to the file the rotation just renamed. The node log root and everything under it
 * belong to this owner, so each level the writer cannot search gains the other-search bit — the bit
 * that lets a known name be opened, never a listing. A directory above the root belongs to the
 * machine and is only read: one the writer cannot search is refused with its name.
 */
export async function grantWriterSearch(input: {
  file: string;
  logRoot: string;
  uid: number;
}): Promise<void> {
  const parent = path.dirname(input.file);
  const root = path.resolve(input.logRoot);
  if (parent !== root && !parent.startsWith(`${root}${path.sep}`))
    throw new Error(`project log ${input.file} is outside the node log root ${root}`);
  for (const directory of ancestorsOf(parent)) {
    const metadata = await lstatOrNull(directory);
    if (metadata === null || !metadata.isDirectory())
      throw new Error(`log directory ${directory} is absent or not a directory`);
    if (writerMaySearch(metadata, input.uid)) continue;
    const owned = directory === root || directory.startsWith(`${root}${path.sep}`);
    if (!owned)
      throw new Error(
        `log-parent-not-searchable:${directory}: the log writer (uid ${input.uid}) cannot enter it, so it cannot reopen its log; grant search (chmod o+x ${directory})`,
      );
    await chmod(directory, (metadata.mode & 0o7777) | 0o001);
  }
}
