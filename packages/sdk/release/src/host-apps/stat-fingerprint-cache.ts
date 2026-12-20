import { type BigIntStats, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { AllowedHardLinkCompanion } from '../../../src/bounded-file.ts';

const DEFAULT_MAX_ENTRIES = 1_024;

function formatRegularFingerprint(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.nlink}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
}

/**
 * Stat fingerprint of a regular non-symlink file, or `null` when absent, symlinked, oversized,
 * hard-linked (when `singleLink` is true), or unreadable so the caller falls through to its full
 * validation and refusal path. Asked on the calling thread: every cache of the resident reader
 * asks it on every read, and an asynchronous `lstat` is a round trip through Bun's worker pool
 * (`lstatOrNullSync`).
 */
export async function regularFileFingerprint(
  filePath: string,
  options: { maxBytes?: number; singleLink?: boolean } = {},
): Promise<string | null> {
  let stats: BigIntStats;
  try {
    stats = lstatSync(filePath, { bigint: true });
  } catch {
    // tolerates: missing or unreadable path misses the cache so the caller runs its strict read path.
    return null;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) return null;
  if (options.singleLink === true && stats.nlink !== 1n) return null;
  if (options.maxBytes !== undefined && stats.size > BigInt(options.maxBytes)) {
    return null;
  }
  return formatRegularFingerprint(stats);
}

interface AnchoredRegularStat {
  readonly leafPath: string;
  readonly leafStats: BigIntStats;
  readonly fingerprint: string;
}

function statAnchoredRegularFile(
  root: string,
  relativePath: string,
  maxBytes?: number,
): AnchoredRegularStat | null {
  if (path.isAbsolute(relativePath)) return null;
  const normalized = path.posix.normalize(relativePath.replaceAll('\\', '/'));
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '.' || segment === '..')
  ) {
    return null;
  }
  const parts: string[] = [];
  const resolvedRoot = path.resolve(root);
  let current = resolvedRoot;
  try {
    if (realpathSync(resolvedRoot) !== resolvedRoot) return null;
    const rootStats = lstatSync(current, { bigint: true });
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return null;
    parts.push(`${rootStats.dev}:${rootStats.ino}`);
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index];
      if (segment === undefined) return null;
      current = path.join(current, segment);
      const dirStats = lstatSync(current, { bigint: true });
      if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) return null;
      parts.push(`${dirStats.dev}:${dirStats.ino}`);
    }
    const leaf = segments.at(-1);
    if (leaf === undefined) return null;
    const leafPath = path.join(current, leaf);
    const leafStats = lstatSync(leafPath, { bigint: true });
    if (!leafStats.isFile() || leafStats.isSymbolicLink()) return null;
    if (maxBytes !== undefined && leafStats.size > BigInt(maxBytes)) {
      return null;
    }
    parts.push(formatRegularFingerprint(leafStats));
    return { leafPath, leafStats, fingerprint: parts.join('|') };
  } catch {
    // tolerates: missing or unreadable path segment misses the cache so full anchored reads handle refusals.
    return null;
  }
}

/**
 * Stat fingerprint of a relative path anchored strictly inside `root`, verifying with `lstat`
 * that `root` and every intermediate segment are real directories (never symlinks) and the leaf
 * is a regular non-symlink file. Returns `null` on any anomaly so callers fall through to full
 * anchored validation and exact refusal classification.
 */
export async function anchoredRegularFileFingerprint(
  root: string,
  relativePath: string,
  options: {
    maxBytes?: number;
    singleLink?: boolean;
    allowedHardLinkCompanion?: Omit<AllowedHardLinkCompanion, 'primaryPath'>;
  } = {},
): Promise<string | null> {
  const primary = statAnchoredRegularFile(root, relativePath, options.maxBytes);
  if (primary === null) return null;
  if (options.singleLink !== true || primary.leafStats.nlink === 1n) {
    return primary.fingerprint;
  }
  if (primary.leafStats.nlink !== 2n || options.allowedHardLinkCompanion === undefined) {
    return null;
  }
  const companion = statAnchoredRegularFile(
    options.allowedHardLinkCompanion.root,
    options.allowedHardLinkCompanion.relativePath,
    options.maxBytes,
  );
  if (
    companion === null ||
    companion.leafPath === primary.leafPath ||
    companion.leafStats.nlink !== 2n ||
    companion.leafStats.dev !== primary.leafStats.dev ||
    companion.leafStats.ino !== primary.leafStats.ino
  ) {
    return null;
  }
  return `${primary.fingerprint}|companion:${companion.fingerprint}`;
}

/**
 * Bounded stat-fingerprint cache keyed by path and validated on every read against the current
 * `dev:ino:mtimeNs:ctimeNs:size` fingerprint. `ctimeNs` ensures even same-size in-place rewrites
 * with a restored `mtime` miss immediately.
 */
export class BoundedStatFingerprintCache<Value> {
  readonly #entries = new Map<string, { fingerprint: string; value: Value }>();
  readonly #maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.#maxEntries = maxEntries;
  }

  get(
    key: string,
    fingerprint: string | null,
  ): { hit: true; value: Value } | { hit: false } {
    if (fingerprint === null) {
      this.#entries.delete(key);
      return { hit: false };
    }
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.fingerprint !== fingerprint) {
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  set(key: string, fingerprint: string | null, value: Value): void {
    if (fingerprint === null) {
      this.#entries.delete(key);
      return;
    }
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(key, { fingerprint, value });
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }
}
