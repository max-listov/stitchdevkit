import { type BigIntStats, lstatSync } from 'node:fs';

/**
 * What a file parsed to, kept while it is the same file: the same `dev:ino:size:mtime:ctime`.
 *
 * For a file its writers replace whole, by a rename or a rewrite, and that is read far more often
 * than it is written: the read service checked the same records against their schema on every poll.
 * The fingerprint is taken before the parse, so what is held is never older than what it names. A
 * file that cannot be inspected, or is not a regular file, is parsed every time, so its reader
 * reports what it always reported. What is held is shared between reads and must not be changed.
 * The fingerprint is taken synchronously: an asynchronous `lstat` in Bun is a round trip through its
 * thread pool, which cost the node event indexer more than the call, every two seconds.
 */
export function fileParseMemo<T>(capacity = 8) {
  const held = new Map<string, { fingerprint: string; value: T }>();
  return async function parsedOnce(file: string, parse: () => Promise<T>): Promise<T> {
    let stats: BigIntStats | null;
    try {
      stats = lstatSync(file, { bigint: true });
    } catch {
      // tolerates: a file that cannot be inspected is parsed without the memo, and the parse says why.
      stats = null;
    }
    const fingerprint = stats?.isFile()
      ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
      : null;
    const cached = held.get(file);
    if (fingerprint !== null && cached?.fingerprint === fingerprint) return cached.value;
    const value = await parse();
    held.delete(file);
    if (fingerprint !== null) {
      held.set(file, { fingerprint, value });
      if (held.size > capacity) {
        const oldest = held.keys().next().value;
        if (oldest !== undefined) held.delete(oldest);
      }
    }
    return value;
  };
}
