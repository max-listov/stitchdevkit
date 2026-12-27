import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { isSha256Hex } from '../../../src/wire-primitives.ts';

interface KeyedCacheEntry {
  name: string;
  lastUsedMs: number;
}

/**
 * The content-keyed entries of one cache root, newest use first.
 *
 * Publication and restore both rewrite a file inside an entry, so an entry directory's
 * modification time is its last use and ordering by it is an LRU. Anything that is not a
 * directory named by a digest (a staging directory, a verdict file) is not an entry.
 */
export async function keyedCacheEntries(cacheRoot: string): Promise<KeyedCacheEntry[]> {
  const entries: KeyedCacheEntry[] = [];
  for (const entry of await readdir(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSha256Hex(entry.name)) continue;
    entries.push({
      name: entry.name,
      lastUsedMs: (await stat(path.join(cacheRoot, entry.name))).mtimeMs,
    });
  }
  return entries.sort((left, right) => right.lastUsedMs - left.lastUsedMs);
}

/** Remove every entry beyond the newest `retainedEntries`; the removed entries come back. */
export async function removeEntriesBeyond(
  cacheRoot: string,
  entries: readonly KeyedCacheEntry[],
  retainedEntries: number,
): Promise<KeyedCacheEntry[]> {
  const removed = entries.slice(retainedEntries);
  for (const entry of removed)
    await rm(path.join(cacheRoot, entry.name), { recursive: true, force: true });
  return removed;
}
