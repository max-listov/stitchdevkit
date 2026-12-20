import {
  type StandSourceScanResult,
  scanStandSources,
  standSourceScanKey,
} from './activity.ts';
import type { NodeDevStandDeclaration } from './contract.ts';
import {
  inspectStandRecoverablePresence,
  measureStandReclaimableBytes,
} from './recoverable-paths.ts';

/**
 * A measured byte count is kept while the recoverable paths keep their inode and modification
 * time, and is walked again at least every six hours. Measured on a node with 28 stands, a
 * one-minute lifetime walked every `node_modules` once a minute and kept the resident read service
 * at a third of a core; one round over 29 stands and 22 GB is 27 s of a core, so an hourly one
 * still cost the reader 0.76% of a core on its own. The count is shown, never decided on, and an
 * install that adds or removes an entry is walked again at once.
 */
const DEFAULT_RECLAIMABLE_TTL_MS = 6 * 60 * 60_000;
/**
 * A source scan is kept for five minutes across resident reads: the read shows a stand's last
 * edit, a stand turns idle after an hour by default, and the sweep that parks walks the tree
 * itself. On a node with 28 stands one round walks some 60 000 files for about a second of a core:
 * once per read kept the resident at a tenth of a core, and once a minute was still two percent.
 */
const DEFAULT_SOURCE_TTL_MS = 5 * 60_000;
const SOURCE_STAGGER_BUCKETS = 10;
const DEFAULT_INLINE_BUDGET_MS = 250;
const MAX_CACHE_ENTRIES = 256;

interface ReclaimableCacheEntry {
  bytes: number;
  generation: string;
  expiresAt: number;
}

interface SourceCacheEntry {
  result: StandSourceScanResult;
  expiresAt: number;
}

interface DevStandsReadCacheOptions {
  /** How long a measured reclaimable byte count stays fresh before triggering a background refresh. */
  reclaimableTtlMs?: number;
  /** How long a source tree scan is reused across resident reads. */
  sourceTtlMs?: number;
  /** Maximum time a single resident read waits inline for a cold reclaimable-bytes walk before returning `null` and letting the walk finish in the background. */
  inlineBudgetMs?: number;
  /** Resident lifetime signal: aborted daemon stops populating cache entries from finished background work. */
  signal?: AbortSignal;
  nowMs?: () => number;
  measureReclaimable?: (
    projectRoot: string,
    recoverablePaths: readonly string[],
  ) => Promise<{ existingCount: number; reclaimableBytes: number }>;
  scanSources?: (stand: NodeDevStandDeclaration) => Promise<StandSourceScanResult>;
}

export interface DevStandsReadCache {
  measureReclaimable(input: {
    stand: NodeDevStandDeclaration;
    generation: string;
  }): Promise<{ existingCount: number | null; reclaimableBytes: number | null }>;
  scanSources(stand: NodeDevStandDeclaration): Promise<StandSourceScanResult>;
}

function pruneOldest<V>(map: Map<string, V>): void {
  if (map.size <= MAX_CACHE_ENTRIES) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

async function waitWithinBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  if (budgetMs <= 0) return { settled: false };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const deadline = new Promise<{ settled: false }>((resolve) => {
      timer = setTimeout(() => resolve({ settled: false }), budgetMs);
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    });
    return await Promise.race([
      promise.then((value): { settled: true; value: T } => ({ settled: true, value })),
      deadline,
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Bounded TTL and singleflight cache for resident `node-dev-stands-read` polls.
 *
 * Keeps fast anchored presence, live systemd roles and live `state.json`/pin state
 * uncached, while bounding multi-GB `node_modules` byte walks so a 15-second poll never exceeds
 * the local read socket's 2-second budget or starves sibling resident reads.
 */
export function createDevStandsReadCache(
  options: DevStandsReadCacheOptions = {},
): DevStandsReadCache {
  const reclaimableTtlMs = options.reclaimableTtlMs ?? DEFAULT_RECLAIMABLE_TTL_MS;
  const sourceTtlMs = options.sourceTtlMs ?? DEFAULT_SOURCE_TTL_MS;
  const inlineBudgetMs = options.inlineBudgetMs ?? DEFAULT_INLINE_BUDGET_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const measureImpl =
    options.measureReclaimable ??
    ((projectRoot: string, recoverablePaths: readonly string[]) =>
      measureStandReclaimableBytes(projectRoot, recoverablePaths, {
        mode: 'live',
        yieldDelayMs: 5,
        entriesPerTurn: 1_024,
        ...(options.signal ? { signal: options.signal } : {}),
      }));
  const scanImpl = options.scanSources ?? scanStandSources;

  const reclaimableEntries = new Map<string, ReclaimableCacheEntry>();
  const reclaimableInFlight = new Map<string, Promise<number | null>>();
  /*
   * Byte walks run one at a time. A resident that starts with every count cold began a walk per
   * stand on its first read, and every turn of the event loop then served all of them: some
   * twenty-eight thousand `lstat` calls between two steps of any other read, so a host apps
   * snapshot of a tenth of a second outlived its client's two-second budget for some forty
   * seconds after each update. One walk at a time takes longer to warm and holds a turn for one
   * slice.
   */
  let walkQueue: Promise<unknown> = Promise.resolve();
  let walksPending = 0;
  let walkingKey: string | null = null;
  const sourceEntries = new Map<string, SourceCacheEntry>();
  const sourceInFlight = new Map<string, Promise<StandSourceScanResult>>();
  const sourceInitialSlot = new Map<string, number>();
  let nextSourceSlot = 0;

  /*
   * Spread initial source-scan expirations across the TTL window so a resident that warms dozens
   * of stands on its first poll never expires and re-walks all of them in one snapshot five
   * minutes later. Slot 0 keeps the full TTL; every subsequent refresh uses the full TTL, so no
   * entry ever stays cached past `sourceTtlMs`.
   */
  function initialSourceTtlMs(key: string): number {
    if (sourceTtlMs <= 0) return sourceTtlMs;
    const existingSlot = sourceInitialSlot.get(key);
    if (existingSlot !== undefined) return sourceTtlMs;
    const slot = nextSourceSlot;
    nextSourceSlot += 1;
    sourceInitialSlot.set(key, slot);
    pruneOldest(sourceInitialSlot);
    const bucket = slot % SOURCE_STAGGER_BUCKETS;
    if (bucket === 0) return sourceTtlMs;
    return Math.max(
      1,
      Math.round(
        (sourceTtlMs * (SOURCE_STAGGER_BUCKETS - bucket)) / SOURCE_STAGGER_BUCKETS,
      ),
    );
  }

  function startReclaimableRefresh(
    key: string,
    stand: NodeDevStandDeclaration,
    generation: string,
  ): Promise<number | null> {
    const existing = reclaimableInFlight.get(key);
    if (existing) return existing;
    walksPending += 1;
    const task = walkQueue
      .then(() => {
        if (options.signal?.aborted) return null;
        walkingKey = key;
        return measureImpl(stand.projectRoot, stand.recoverablePaths);
      })
      .then((measured) => {
        if (measured === null) return null;
        if (!options.signal?.aborted) {
          reclaimableEntries.set(key, {
            bytes: measured.reclaimableBytes,
            generation,
            expiresAt: nowMs() + reclaimableTtlMs,
          });
          pruneOldest(reclaimableEntries);
        }
        return measured.reclaimableBytes;
      })
      // tolerates: background directory walk failure leaves reclaimableBytes as null until the next poll.
      .catch(() => null)
      .finally(() => {
        walksPending -= 1;
        if (walkingKey === key) walkingKey = null;
        if (reclaimableInFlight.get(key) === task) reclaimableInFlight.delete(key);
      });
    walkQueue = task;
    reclaimableInFlight.set(key, task);
    return task;
  }

  return {
    async measureReclaimable({ stand, generation }) {
      let presence: { existingCount: number; paths: string[]; identity: string };
      try {
        presence = await inspectStandRecoverablePresence(
          stand.projectRoot,
          stand.recoverablePaths,
        );
      } catch {
        // tolerates: unsafe or unreadable recoverable path; caller marks the stand `unknown` fail-closed.
        return { existingCount: null, reclaimableBytes: null };
      }
      const key = `${stand.id}\0${stand.projectRoot}\0${presence.paths.join('\0')}`;
      const fullGeneration = `${generation}\0${presence.existingCount}\0${presence.identity}`;
      if (presence.existingCount === 0) {
        reclaimableEntries.delete(key);
        return { existingCount: 0, reclaimableBytes: 0 };
      }
      const now = nowMs();
      const cached = reclaimableEntries.get(key);
      if (cached && cached.generation === fullGeneration && now < cached.expiresAt) {
        return { existingCount: presence.existingCount, reclaimableBytes: cached.bytes };
      }
      // A walk queued behind another cannot finish within the budget, so the read does not wait for it.
      const walksNow = walksPending === 0 || walkingKey === key;
      const pending = startReclaimableRefresh(key, stand, fullGeneration);
      const waited = await waitWithinBudget(pending, walksNow ? inlineBudgetMs : 0);
      if (waited.settled) {
        return { existingCount: presence.existingCount, reclaimableBytes: waited.value };
      }
      return {
        existingCount: presence.existingCount,
        reclaimableBytes:
          cached && cached.generation === fullGeneration ? cached.bytes : null,
      };
    },

    async scanSources(stand) {
      const key = standSourceScanKey(stand);
      const now = nowMs();
      const cached = sourceEntries.get(key);
      if (cached && now < cached.expiresAt) return cached.result;
      const existing = sourceInFlight.get(key);
      if (existing) return existing;
      const task = scanImpl(stand)
        .then((result) => {
          if (!options.signal?.aborted) {
            sourceEntries.set(key, {
              result,
              expiresAt: nowMs() + initialSourceTtlMs(key),
            });
            pruneOldest(sourceEntries);
          }
          return result;
        })
        .finally(() => {
          if (sourceInFlight.get(key) === task) sourceInFlight.delete(key);
        });
      sourceInFlight.set(key, task);
      return task;
    },
  };
}
