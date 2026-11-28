import { readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * A tree walk that refuses what it cannot hash, rather than skipping it.
 *
 * The ordinary way to list a directory is to keep the files and the
 * directories, which quietly discards everything else. For a walk whose whole
 * purpose is to produce a digest, discarding is the worst possible answer: a
 * symlink is *followed* by every reader that comes later, so the bytes behind
 * it reach the build and reach the artifact while appearing in no digest at
 * all. The claim "this digest covers exactly the bytes the build will read"
 * becomes false, silently, for the one input class that was added to make it
 * true.
 *
 * Sockets, fifos and devices are the same shape of problem arriving by a
 * different door: there is nothing stable to hash, and a walk that says nothing
 * about them is a walk that says the tree was fully covered.
 *
 * So the walk stops at the first entry it cannot hash and names it. Both
 * callers — the portable artifact verifier and the build-data snapshot — were
 * written separately against this, one refusing and one silently skipping;
 * having one walk is what stops the two answers from drifting apart again.
 */
interface UnhashableEntry {
  /** Relative to the walk root, so a refusal names something the reader can find. */
  path: string;
  kind: 'symlink' | 'special';
}

interface HashableFiles {
  /** Regular files, relative to the root, canonically sorted. */
  files: string[];
  /** The first entry that cannot be hashed, or null when the tree is wholly readable. */
  unhashable: UnhashableEntry | null;
}

export async function collectHashableFiles(
  root: string,
  within = '',
): Promise<HashableFiles> {
  const entries = await readdir(path.join(root, within), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relative = path.join(within, entry.name);
    /*
     * Checked before `isDirectory`, because `readdir` reports a symlink as a
     * symlink and a caller that asks the other question first never sees it.
     */
    if (entry.isSymbolicLink()) {
      return { files, unhashable: { path: relative, kind: 'symlink' } };
    }
    if (entry.isDirectory()) {
      const nested = await collectHashableFiles(root, relative);
      if (nested.unhashable) return { files, unhashable: nested.unhashable };
      files.push(...nested.files);
      continue;
    }
    if (!entry.isFile()) {
      return { files, unhashable: { path: relative, kind: 'special' } };
    }
    files.push(relative);
  }
  return { files: files.sort(), unhashable: null };
}

/** What an operator reads when a tree carried something no digest can cover. */
export function describeUnhashableEntry(entry: UnhashableEntry): string {
  return entry.kind === 'symlink'
    ? `${entry.path} is a symlink: whatever it points at is read as though it were here and appears in no digest`
    : `${entry.path} is not a regular file: there is nothing stable to hash`;
}
