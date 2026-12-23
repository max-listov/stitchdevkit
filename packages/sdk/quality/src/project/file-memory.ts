import { type BigIntStats, statSync } from 'node:fs';

/**
 * How old a file's last change must be before its stamp may stand for its content. File clocks
 * advance in kernel ticks of a few milliseconds, so two writes inside one tick that keep the size
 * leave every field of a stamp equal; a file changed this recently is read again instead.
 */
const SETTLED_AFTER_MS = 50;

/** Far above the checkouts of one machine; a resident program must not grow with every path asked. */
const MAX_ENTRIES = 4_096;

function statOf(file: string): BigIntStats | null {
  try {
    return statSync(file, { bigint: true, throwIfNoEntry: false }) ?? null;
  } catch {
    // tolerates: a path that cannot be asked about (no permission, a parent that is a file); it
    // declares nothing to this process, and the next call asks again.
    return null;
  }
}

/** Whether something is at `file`, links followed. */
export function isThere(file: string): boolean {
  return statOf(file) !== null;
}

/** Whether `file` is a directory, links followed. */
export function isDirectory(file: string): boolean {
  return statOf(file)?.isDirectory() === true;
}

/**
 * Remembers what was read from a file (or a directory's listing) for as long as the file stays the
 * one that was read: device, inode, size, and change times to the nanosecond. The answer is `null`
 * when nothing is there. A read that throws is `null` for this call only and is not remembered, so
 * one failed moment does not become the answer for the life of a daemon; a reader that has settled
 * the question returns `null` itself. Calls that ask together share one read.
 */
export function createFileMemory<T>(): (
  file: string,
  read: () => Promise<T | null>,
) => Promise<T | null> {
  const kept = new Map<string, { stamp: string; value: Promise<T | null> }>();
  return (file, read) => {
    const stat = statOf(file);
    if (stat === null) {
      kept.delete(file);
      return Promise.resolve(null);
    }
    const { dev, ino, size, mtimeNs, ctimeNs } = stat;
    const stamp = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    const known = kept.get(file);
    if (known?.stamp === stamp) return known.value;
    kept.delete(file);
    const value = read().catch(() => {
      // tolerates: a read that failed; the answer is not remembered and the next call reads again.
      if (kept.get(file)?.value === value) kept.delete(file);
      return null;
    });
    if (Date.now() - Number(ctimeNs / 1_000_000n) > SETTLED_AFTER_MS) {
      const oldest = kept.size >= MAX_ENTRIES ? kept.keys().next().value : undefined;
      if (oldest !== undefined) kept.delete(oldest);
      kept.set(file, { stamp, value });
    }
    return value;
  };
}
