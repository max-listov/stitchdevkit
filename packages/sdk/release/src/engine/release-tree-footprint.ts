import type { Stats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, lstatOrNull, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { ReleaseRetentionInventoryError } from './release-retention-inventory.ts';

const MAX_DIRECTORY_DEPTH = 1_024;
const MAX_ENTRIES = 1_000_000;
/** Directory entries examined at once; enough to keep the disk queue full. */
const METADATA_CONCURRENCY = 64;

interface ReleaseTreeFootprint {
  /** Reclaimable bytes if this root alone is removed — `measureReleaseTree().bytes`. */
  bytes: number;
  entries: number;
  status: 'measured' | 'live-tree-churn';
}

type Hardlink = { size: number; nlink: number; occurrences: number };

/**
 * How many bytes a tree occupies, answered from metadata alone.
 *
 * The capacity check before a candidate asks one question — how much room does
 * the serving generation take — and used to answer it with the retention
 * inventory, which reads and hashes every file to build an identity digest the
 * check then threw away. Measured at a consumer: 331 thousand files, 2.7 GB,
 * two and a half to four minutes of every such release, on the production node,
 * spent reading bytes whose sum `lstat` already knows. The same walk over a
 * 743 thousand entry checkout took 537 seconds with content and 2.4 without,
 * with equal bytes.
 *
 * Reclamation asked the same question of prepare and build caches, twice per
 * run, and hashed 3.9 GB of one cache in 292 seconds to learn its size; a run
 * that long yields to every release that arrives, so it never finished, so the
 * next release found no recorded size and walked the serving tree itself. Only
 * release roots keep the content-bound inventory, because their digest is
 * evidence; everything that only needs a size asks here.
 *
 * The byte arithmetic is the inventory's, not a second opinion: a second name
 * for one inode counts once, an inode linked outside the root is shared and not
 * reclaimable, a symlink costs its own size. Identity is deliberately absent —
 * whoever needs to know the tree is the same tree keeps using the inventory.
 */
export async function measureReleaseTreeFootprint(
  root: string,
  mode: 'strict' | 'live-pinned' = 'live-pinned',
  options: { assertContinue?: () => Promise<void>; batchEntries?: number } = {},
): Promise<ReleaseTreeFootprint> {
  const requestedRoot = path.resolve(root);
  const requestedMetadata = await lstatOrNull(requestedRoot);
  if (requestedMetadata?.isSymbolicLink()) {
    throw new ReleaseRetentionInventoryError('root-ambiguous', requestedRoot);
  }
  /* A root that is not there resolves to itself and fails the next read by name; any other failure stops here. */
  const resolvedRoot =
    (await orNullWhenAbsent(() => realpath(requestedRoot))) ?? requestedRoot;
  const rootMetadata = await lstat(resolvedRoot);
  if (!rootMetadata.isDirectory()) {
    throw new ReleaseRetentionInventoryError('root-ambiguous', resolvedRoot);
  }

  const hardlinks = new Map<string, Hardlink>();
  let nonFileBytes = 0;
  let entries = 1;
  /*
   * A serving tree is live, and a name that vanishes mid-walk is churn. A tree
   * about to be judged for removal is not: there a vanished name means the plan
   * no longer describes the disk, and that is the inventory's strict refusal.
   */
  let churn = false;
  const changed = (target: string): void => {
    if (mode === 'strict') {
      throw new ReleaseRetentionInventoryError(
        'tree-changed-during-inventory',
        path.relative(resolvedRoot, target) || '.',
      );
    }
    churn = true;
  };
  const batchEntries = options.batchEntries ?? 128;
  let nextYield = batchEntries;
  /* Reclamation yields to a waiting release; the walk keeps giving it the chance. */
  const yieldPoint = async (): Promise<void> => {
    if (entries < nextYield) return;
    nextYield = entries + batchEntries;
    await options.assertContinue?.();
  };

  const count = (target: string, metadata: Stats): void => {
    entries += 1;
    if (entries > MAX_ENTRIES) {
      throw new ReleaseRetentionInventoryError(
        'entry-limit-exceeded',
        path.relative(resolvedRoot, target) || '.',
      );
    }
    if (metadata.isSymbolicLink()) {
      nonFileBytes += metadata.size;
      return;
    }
    if (!metadata.isFile()) {
      if (metadata.isDirectory()) return;
      throw new ReleaseRetentionInventoryError(
        'unsupported-inode',
        path.relative(resolvedRoot, target),
      );
    }
    const key = `${metadata.dev}:${metadata.ino}`;
    const previous = hardlinks.get(key);
    if (previous) previous.occurrences += 1;
    else
      hardlinks.set(key, { size: metadata.size, nlink: metadata.nlink, occurrences: 1 });
  };

  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_DIRECTORY_DEPTH) {
      throw new ReleaseRetentionInventoryError(
        'directory-depth-exceeded',
        path.relative(resolvedRoot, directory) || '.',
      );
    }
    const names: string[] = await readdir(directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (!isMissing(error) || directory === resolvedRoot) throw error;
        changed(directory);
        return [];
      },
    );
    for (let start = 0; start < names.length; start += METADATA_CONCURRENCY) {
      await yieldPoint();
      const batch = names.slice(start, start + METADATA_CONCURRENCY);
      const found = await Promise.all(
        batch.map(async (name) => {
          const target = path.join(directory, name);
          const metadata = await lstatOrNull(target);
          if (!metadata) {
            changed(target);
            return null;
          }
          return { target, metadata };
        }),
      );
      const directories: string[] = [];
      for (const entry of found) {
        if (!entry) continue;
        count(entry.target, entry.metadata);
        if (entry.metadata.isDirectory()) directories.push(entry.target);
      }
      await Promise.all(directories.map((child) => walk(child, depth + 1)));
    }
    if (mode !== 'strict') return;
    /* A name that appeared while the directory was counted is the same refusal. */
    // tolerates: a directory that cannot be listed again; null counts as changed, the same refusal as a name that appeared.
    const after = await readdir(directory).catch(() => null);
    if (
      after === null ||
      after.length !== names.length ||
      !after.every((name) => names.includes(name))
    )
      changed(directory);
  };
  await options.assertContinue?.();
  await walk(resolvedRoot, 0);

  let exclusiveFileBytes = 0;
  for (const value of hardlinks.values()) {
    if (value.nlink === value.occurrences) exclusiveFileBytes += value.size;
  }
  const bytes = exclusiveFileBytes + nonFileBytes;
  if (!Number.isSafeInteger(bytes)) {
    throw new ReleaseRetentionInventoryError('byte-range-exceeded', '.');
  }
  return { bytes, entries, status: churn ? 'live-tree-churn' : 'measured' };
}
