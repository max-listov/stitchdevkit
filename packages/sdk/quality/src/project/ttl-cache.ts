import { type BigIntStats, realpathSync } from 'node:fs';
import path from 'node:path';

/** Default upper bound per cache table so resident daemons cannot grow without bound. */
export const DEFAULT_CACHE_MAX_ENTRIES = 4_096;

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

/**
 * Whether a cached path key overlaps an invalidation scope: exact match, inside the scope,
 * an ancestor directory of the scope, or the immediate parent directory (whose listings and
 * sibling halves change when an entry is added or removed).
 */
function pathMatchesScope(key: string, scope: string): boolean {
  const normalizedScope = path.resolve(scope);
  if (key === normalizedScope) return true;
  if (key.startsWith(`${normalizedScope}${path.sep}`)) return true;
  if (normalizedScope.startsWith(`${key}${path.sep}`)) return true;
  return key === path.dirname(normalizedScope);
}

export interface BoundedTtlCache<T> {
  get(key: string): { readonly hit: true; readonly value: T } | { readonly hit: false };
  set(key: string, value: T, ttlMs: number): void;
  delete(key: string): void;
  invalidate(predicate?: (key: string, value: T) => boolean): void;
  readonly size: number;
}

/**
 * Bounded LRU TTL cache storing both positive and negative results (`null`, empty lists, etc.).
 * When `ttlMs <= 0`, `set` is a no-op so callers can disable TTL caching deterministically.
 */
function createBoundedTtlCache<T>(
  options: { readonly maxEntries?: number; readonly now?: () => number } = {},
): BoundedTtlCache<T> {
  const maxEntries = Math.max(0, options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES);
  const now = options.now ?? Date.now;
  const entries = new Map<string, CacheEntry<T>>();

  return {
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return { hit: false };
      if (now() >= entry.expiresAt) {
        entries.delete(key);
        return { hit: false };
      }
      entries.delete(key);
      entries.set(key, entry);
      return { hit: true, value: entry.value };
    },
    set(key, value, ttlMs) {
      if (ttlMs <= 0 || maxEntries <= 0) return;
      entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, { value, expiresAt: now() + ttlMs });
    },
    delete(key) {
      entries.delete(key);
    },
    invalidate(predicate) {
      if (predicate === undefined) {
        entries.clear();
        return;
      }
      for (const [key, entry] of [...entries.entries()]) {
        if (predicate(key, entry.value)) entries.delete(key);
      }
    },
    get size() {
      return entries.size;
    },
  };
}

function invalidationScopes(directory: string): string[] {
  const resolved = path.resolve(directory);
  const scopes = [resolved];
  try {
    const real = realpathSync(resolved);
    if (real !== resolved) scopes.push(real);
  } catch {
    // tolerates: a removed or unresolvable target; invalidation still matches the unresolved path.
  }
  return scopes;
}

/** Minimal shape of a cached `locate` result needed for scoped invalidation. */
export interface LocatedLike {
  readonly project: string | null;
  readonly repository: string | null;
  readonly faces: readonly string[];
  readonly checkouts: readonly { readonly dir: string }[];
}

function locatedMatchesScope(key: string, value: LocatedLike, scope: string): boolean {
  if (pathMatchesScope(key, scope)) return true;
  if (path.dirname(key) === path.dirname(scope)) return true;
  return (
    value.faces.some((dir) => pathMatchesScope(dir, scope)) ||
    value.checkouts.some(({ dir }) => pathMatchesScope(dir, scope))
  );
}

/**
 * Bounded TTL and negative-cache layer shared by `stat`, `realpath`, `halvesIn` and `locate`
 * inside one `ProjectReader`, with deduplication of concurrent lookups and explicit invalidation.
 */
export function createProjectCache<Half, Located extends LocatedLike>(options: {
  readonly ttlMs: number;
  readonly negativeTtlMs: number;
  readonly maxEntries: number;
  readonly now: () => number;
  readonly readStat: (file: string) => BigIntStats | null;
}) {
  const { ttlMs, negativeTtlMs, maxEntries, now, readStat } = options;
  const statCache = createBoundedTtlCache<BigIntStats | null>({ maxEntries, now });
  const realDirectories = createBoundedTtlCache<string | null>({ maxEntries, now });
  const halvesCache = createBoundedTtlCache<Half[]>({ maxEntries, now });
  const locatedCache = createBoundedTtlCache<Located>({ maxEntries, now });
  /* What a checkout is read from outside its own folder; it outlives the answers read from it. */
  const outsideFiles = createBoundedTtlCache<readonly string[]>({ maxEntries, now });
  const inFlightHalves = new Map<string, Promise<Half[]>>();
  const inFlightLocated = new Map<string, Promise<Located>>();
  let readErrorCount = 0;

  const stat = (file: string): BigIntStats | null => {
    const hit = statCache.get(file);
    if (hit.hit) return hit.value;
    const stats = readStat(file);
    statCache.set(file, stats, stats === null ? negativeTtlMs : ttlMs);
    return stats;
  };

  const isThere = (file: string): boolean => stat(file) !== null;
  const isDirectory = (file: string): boolean => stat(file)?.isDirectory() === true;

  const realDirectory = (directory: string): string | null => {
    if (!path.isAbsolute(directory)) return null;
    const hit = realDirectories.get(directory);
    if (hit.hit) return hit.value;
    let resolved: string | null = null;
    if (isDirectory(directory)) {
      try {
        resolved = realpathSync(directory);
      } catch {
        // tolerates: a directory removed between the two questions; it is in no project.
        resolved = null;
      }
    }
    realDirectories.set(directory, resolved, resolved === null ? negativeTtlMs : ttlMs);
    return resolved;
  };

  const memoize = <T>(
    cache: BoundedTtlCache<T>,
    inFlight: Map<string, Promise<T>>,
    key: string,
    compute: () => Promise<T>,
    isNegative: (value: T) => boolean,
  ): Promise<T> => {
    const hit = cache.get(key);
    if (hit.hit) return Promise.resolve(hit.value);
    const pending = inFlight.get(key);
    if (pending !== undefined) return pending;
    const errorsBefore = readErrorCount;
    const work = compute()
      .then((value) => {
        if (readErrorCount === errorsBefore && inFlight.get(key) === work) {
          cache.set(key, value, isNegative(value) ? negativeTtlMs : ttlMs);
        }
        return value;
      })
      .finally(() => {
        if (inFlight.get(key) === work) inFlight.delete(key);
      });
    inFlight.set(key, work);
    return work;
  };

  return {
    stat,
    isThere,
    isDirectory,
    realDirectory,
    /** Name the files outside `root` its answer comes from, so forgetting `root` forgets them. */
    readsOutside: (root: string, files: readonly string[]) =>
      outsideFiles.set(root, files, 2 * ttlMs),
    noteReadError: () => {
      readErrorCount += 1;
    },
    halves: (directory: string, compute: () => Promise<Half[]>) =>
      memoize(halvesCache, inFlightHalves, directory, compute, (h) => h.length === 0),
    located: (real: string, compute: () => Promise<Located>) =>
      memoize(
        locatedCache,
        inFlightLocated,
        real,
        compute,
        (l) => l.project === null && l.repository === null,
      ),
    invalidate(directory?: string): void {
      if (directory === undefined) {
        statCache.invalidate();
        outsideFiles.invalidate();
        realDirectories.invalidate();
        halvesCache.invalidate();
        locatedCache.invalidate();
        inFlightHalves.clear();
        inFlightLocated.clear();
        return;
      }
      const scopes = invalidationScopes(directory);
      const matchesAny = (key: string) =>
        scopes.some((scope) => pathMatchesScope(key, scope));
      statCache.invalidate(matchesAny);
      outsideFiles.invalidate((root, files) => {
        if (!matchesAny(root)) return false;
        for (const file of files) statCache.delete(file);
        return true;
      });
      realDirectories.invalidate(
        (key, value) => matchesAny(key) || (value !== null && matchesAny(value)),
      );
      halvesCache.invalidate(matchesAny);
      locatedCache.invalidate((key, value) =>
        scopes.some((scope) => locatedMatchesScope(key, value, scope)),
      );
      for (const key of [...inFlightHalves.keys()])
        if (matchesAny(key)) inFlightHalves.delete(key);
      for (const key of [...inFlightLocated.keys()])
        if (
          scopes.some(
            (scope) =>
              pathMatchesScope(key, scope) || path.dirname(key) === path.dirname(scope),
          )
        )
          inFlightLocated.delete(key);
    },
  };
}
