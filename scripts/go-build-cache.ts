import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../packages/sdk/src/fs-presence.ts';

/** What the Go build cache of an account may hold between runs: a cold check of the module writes under 100 MB. */
const GO_BUILD_CACHE_LIMIT_BYTES = 1024 ** 3;
/**
 * An entry used this recently stays whatever the size: a neighbour's build may be about to open it.
 * Go stamps an entry it uses at most once an hour, so the hour is part of the margin.
 */
export const GO_BUILD_CACHE_FRESH_MS = 90 * 60_000;

interface CacheEntry {
  file: string;
  bytes: number;
  usedMs: number;
}

async function entriesOf(cache: string): Promise<CacheEntry[]> {
  const shards = (await orNullWhenAbsent(() => readdir(cache))) ?? [];
  const found = await Promise.all(
    /* `00` to `ff` hold the entries; the lock, the README and the fuzz corpus beside them are Go's. */
    shards
      .filter((name) => /^[0-9a-f]{2}$/u.test(name))
      .map(async (shard) => {
        const directory = path.join(cache, shard);
        const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
        return await Promise.all(
          names
            .filter((name) => name.endsWith('-a') || name.endsWith('-d'))
            .map(async (name) => {
              const file = path.join(directory, name);
              const stats = await orNullWhenAbsent(() => stat(file));
              return stats?.isFile()
                ? { file, bytes: stats.blocks * 512, usedMs: stats.mtimeMs }
                : null;
            }),
        );
      }),
  );
  return found.flat().filter((entry) => entry !== null);
}

/**
 * Bring a Go build cache back under its limit by removing the entries used longest ago.
 *
 * Go itself removes only what nothing used for five days, whatever that adds up to: every run of
 * this repository that changes the module writes new objects, and one account's cache reached 2.5 GB
 * in a week. A missing entry is a cache miss that Go compiles again.
 */
export async function trimGoBuildCache(
  cache: string,
  limits: { limitBytes?: number; nowMs?: number } = {},
): Promise<{ bytes: number; removedBytes: number }> {
  const limitBytes = limits.limitBytes ?? GO_BUILD_CACHE_LIMIT_BYTES;
  const freshAfterMs = (limits.nowMs ?? Date.now()) - GO_BUILD_CACHE_FRESH_MS;
  const entries = (await entriesOf(cache)).sort(
    (left, right) => left.usedMs - right.usedMs || left.file.localeCompare(right.file),
  );
  const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  let removedBytes = 0;
  for (const entry of entries) {
    if (total - removedBytes <= limitBytes || entry.usedMs > freshAfterMs) break;
    await rm(entry.file, { force: true });
    removedBytes += entry.bytes;
  }
  return { bytes: total - removedBytes, removedBytes };
}
