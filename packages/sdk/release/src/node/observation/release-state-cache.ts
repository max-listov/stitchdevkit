import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import type { EncodedIndexRecords } from '../release/index-codec.ts';
import { indexFile } from './release-identity.ts';
import { MAX_INDEX_BYTES, readState } from './release-state.ts';
import type { IndexState } from './release-state-schema.ts';

const MAX_CUTOVER_RECEIPT_FILES_FOR_FAST_PATH = 64;

export interface SourceJournalFingerprint {
  readonly runtimeRoot: string;
  readonly fingerprint: string;
}

interface ReconcileQuietSnapshot {
  readonly indexStatKey: string;
  readonly catalogStatKey: string;
  readonly cutoverSignature: string;
  readonly sourceEvidenceStatKey: string;
  readonly hasUncapturedSourceEvidence: boolean;
  readonly sourceJournalFingerprints: readonly SourceJournalFingerprint[];
  readonly catalogRevision: number;
  readonly inspectedSources: number;
}

interface CachedObservationIndexEntry {
  readonly statKey: string;
  readonly state: IndexState;
  readonly unknownKeys: readonly string[];
  /** `source-evidence` as it stood when every retained event had its evidence there; `null` when one had not. */
  readonly settledEvidenceKey: string | null;
  readonly lastReconcileQuietSnapshot: ReconcileQuietSnapshot | null;
}

export interface ObservationIndexStateCache {
  /** The text of the records this process wrote, for `writeState`. */
  readonly encodedRecords: EncodedIndexRecords;
  loadForRead(stateRoot: string): Promise<{ state: IndexState; unknownKeys: string[] }>;
  checkQuietReconcile(input: {
    stateRoot: string;
    catalogFile: string;
    cutoverDirectory: string;
  }): Promise<{
    state: IndexState;
    unknownKeys: string[];
    snapshot: ReconcileQuietSnapshot;
  } | null>;
  /**
   * The state a pass may change, when the index and its evidence are still what this process left: a copy as deep
   * as a pass writes, so a reader that holds the cached one goes on reading it. `null` when the files are to be read.
   */
  takeForReconcile(stateRoot: string): Promise<{
    state: IndexState;
    unknownKeys: string[];
    acceptedProjections: null;
  } | null>;
  invalidate(): void;
  storeAfterPersist(input: {
    stateRoot: string;
    state: IndexState;
    unknownKeys: readonly string[];
    settledEvidenceKey?: string | null;
    /** The state has the records the cache had before `invalidate()`: what was known of their evidence still holds. */
    sameRecords?: true;
    quietSnapshot?: Omit<ReconcileQuietSnapshot, 'indexStatKey'> | null;
  }): Promise<void>;
  storeAfterReconcile(input: {
    stateRoot: string;
    state: IndexState;
    unknownKeys: readonly string[];
    eligible: boolean;
    catalogStatKey: string | null;
    cutoverSignature: string | null;
    sourceJournalFingerprints: readonly SourceJournalFingerprint[];
    catalogRevision: number;
    inspectedSources: number;
  }): Promise<void>;
  hasUncapturedSourceEvidence(stateRoot: string, state: IndexState): Promise<boolean>;
}

type LstatOutcome =
  { status: 'ok'; stats: BigIntStats } | { status: 'absent' } | { status: 'error' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatStatKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.size}`;
}

/**
 * Synchronous, like every file call of the quiet check: the node event indexer runs it every two
 * seconds, and each asynchronous file call in Bun is a round trip through its thread pool that
 * costs more than the call.
 */
async function inspectLstat(target: string): Promise<LstatOutcome> {
  try {
    return { status: 'ok', stats: lstatSync(target, { bigint: true }) };
  } catch (error: unknown) {
    // tolerates: missing or unreadable path resolves to absent or error so cache misses fail closed.
    return isMissing(error) ? { status: 'absent' } : { status: 'error' };
  }
}

/** Stat fingerprint of an ordinary regular file (never a symlink), or null on miss/error. */
async function regularFileStatKey(filePath: string): Promise<string | null> {
  const inspected = await inspectLstat(filePath);
  if (inspected.status !== 'ok') return null;
  if (!inspected.stats.isFile() || inspected.stats.isSymbolicLink()) return null;
  return formatStatKey(inspected.stats);
}

/**
 * Stat fingerprint of the observation index, which the cached state stands for. `ctimeNs` is in it
 * because `mtime` can be put back (`utimes`, `touch -r`) while the kernel moves `ctime` on every
 * write, so a same-size rewrite in place with its old `mtime` still misses. The journal
 * fingerprints keep `mtime`: their writer appends by rename, which moves it.
 */
async function indexFileStatKey(stateRoot: string): Promise<string | null> {
  const inspected = await inspectLstat(indexFile(stateRoot));
  if (inspected.status !== 'ok') return null;
  if (!inspected.stats.isFile() || inspected.stats.isSymbolicLink()) return null;
  return `${formatStatKey(inspected.stats)}:${inspected.stats.ctimeNs}`;
}

/** Stat fingerprint of `catalog.json`, distinguishing absence from a regular file. */
export async function catalogStatKey(catalogFile: string): Promise<string | null> {
  const inspected = await inspectLstat(catalogFile);
  if (inspected.status === 'absent') return 'absent';
  if (inspected.status !== 'ok') return null;
  if (!inspected.stats.isFile() || inspected.stats.isSymbolicLink()) return null;
  return `file:${formatStatKey(inspected.stats)}`;
}

/**
 * Bounded signature of `identity-cutovers/receipts` for quiet fast-path checks.
 *
 * Non-directories, symlinks, unreadable paths and directories holding more than 64 files
 * return `null` so the slow path runs and preserves every refusal (`cutover-receipt-directory-invalid`,
 * `CutoverReceiptLimitError`, `O_NOFOLLOW`).
 */
export async function cutoverSignature(cutoverDirectory: string): Promise<string | null> {
  const directory = path.join(cutoverDirectory, 'identity-cutovers', 'receipts');
  const inspected = await inspectLstat(directory);
  if (inspected.status === 'absent') return 'absent';
  if (inspected.status !== 'ok') return null;
  if (!inspected.stats.isDirectory() || inspected.stats.isSymbolicLink()) return null;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    // tolerates: unreadable receipt directory forces slow path so readIdentityCutoverReceipts reports the error.
    return null;
  }
  if (names.length > MAX_CUTOVER_RECEIPT_FILES_FOR_FAST_PATH) return null;
  const jsonNames = names.filter((name) => name.endsWith('.json')).sort();
  const fileKeys = await Promise.all(
    jsonNames.map(async (name) => {
      const key = await regularFileStatKey(path.join(directory, name));
      return key === null ? null : `${name}=${key}`;
    }),
  );
  const formattedFiles: string[] = [];
  for (const entry of fileKeys) {
    if (entry === null) return null;
    formattedFiles.push(entry);
  }
  return `dir:${formatStatKey(inspected.stats)}|${formattedFiles.join('|')}`;
}

/** Stat fingerprint of the `source-evidence` directory, or null when invalid/unreadable. */
async function sourceEvidenceStatKey(stateRoot: string): Promise<string | null> {
  const directory = path.join(stateRoot, 'source-evidence');
  const inspected = await inspectLstat(directory);
  if (inspected.status === 'absent') return 'absent';
  if (inspected.status !== 'ok') return null;
  if (!inspected.stats.isDirectory() || inspected.stats.isSymbolicLink()) return null;
  return `dir:${formatStatKey(inspected.stats)}`;
}

/**
 * Stat fingerprint of one observation source without listing its entries.
 *
 * Verifies with `lstat` that `runtimeRoot` and `entries` are real directories (not symlinks)
 * and that `retention.json` is absent or a regular file (not a symlink). Any missing or
 * invalid component returns `null`, forcing the slow path.
 */
export async function sourceJournalFingerprint(
  runtimeRoot: string,
): Promise<string | null> {
  const rootInspected = await inspectLstat(runtimeRoot);
  if (
    rootInspected.status !== 'ok' ||
    !rootInspected.stats.isDirectory() ||
    rootInspected.stats.isSymbolicLink()
  ) {
    return null;
  }
  const journal = path.join(runtimeRoot, 'state', 'runtime', 'observation');
  const [entriesInspected, retentionInspected] = await Promise.all([
    inspectLstat(path.join(journal, 'entries')),
    inspectLstat(path.join(journal, 'retention.json')),
  ]);
  if (
    entriesInspected.status !== 'ok' ||
    !entriesInspected.stats.isDirectory() ||
    entriesInspected.stats.isSymbolicLink()
  ) {
    return null;
  }
  let retentionKey: string;
  if (retentionInspected.status === 'absent') {
    retentionKey = 'absent';
  } else if (
    retentionInspected.status === 'ok' &&
    retentionInspected.stats.isFile() &&
    !retentionInspected.stats.isSymbolicLink()
  ) {
    retentionKey = `file:${formatStatKey(retentionInspected.stats)}`;
  } else {
    return null;
  }
  return [
    `${rootInspected.stats.dev}:${rootInspected.stats.ino}`,
    formatStatKey(entriesInspected.stats),
    retentionKey,
  ].join('|');
}

async function isAvailableSourceArtifact(
  filePath: string,
  expectedDedupeKey: string,
): Promise<boolean> {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    // tolerates: unreadable or symlink source artifact is treated as uncaptured so slow path runs.
    return false;
  }
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size > MAX_INDEX_BYTES) return false;
    const raw: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!isRecord(raw)) return false;
    if (
      raw.schema !== 'node-release-source-artifact/v1' ||
      raw.dedupeKey !== expectedDedupeKey
    ) {
      return false;
    }
    return isRecord(raw.evidence) && raw.evidence.status === 'available';
  } catch {
    // tolerates: malformed source artifact is treated as uncaptured so slow path runs verification.
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * Per-exporter `lstat`-validated cache of the parsed observation index state.
 *
 * Scoped to one `createNodeReleaseObservationExporter` instance so tests and independent
 * processes never share mutable cache state. Callers must call `invalidate()` before any
 * in-place mutation of `state` and call `storeAfterPersist(...)` strictly after `writeState`
 * succeeds under `withObservationIndexLock`.
 */
export function createObservationIndexStateCache(): ObservationIndexStateCache {
  let cached: CachedObservationIndexEntry | null = null;
  let settledBefore: string | null = null;
  const availableEvidenceStatKeys = new Map<string, string>();

  const storeAfterPersist: ObservationIndexStateCache['storeAfterPersist'] = async (
    input,
  ) => {
    const statKey = await indexFileStatKey(input.stateRoot);
    if (statKey === null) {
      cached = null;
      return;
    }
    cached = {
      statKey,
      state: input.state,
      unknownKeys: [...input.unknownKeys],
      settledEvidenceKey: input.sameRecords
        ? settledBefore
        : (input.settledEvidenceKey ?? null),
      lastReconcileQuietSnapshot: input.quietSnapshot
        ? { ...input.quietSnapshot, indexStatKey: statKey }
        : null,
    };
  };

  const hasUncapturedSourceEvidence: ObservationIndexStateCache['hasUncapturedSourceEvidence'] =
    async (stateRoot, state) => {
      const eventKeys: string[] = [];
      for (const record of state.records) {
        if (record.kind === 'event') eventKeys.push(record.dedupeKey);
      }
      if (eventKeys.length === 0) {
        availableEvidenceStatKeys.clear();
        return false;
      }
      const directory = path.join(stateRoot, 'source-evidence');
      let names: string[];
      try {
        names = readdirSync(directory);
      } catch (error: unknown) {
        if (isMissing(error)) {
          availableEvidenceStatKeys.clear();
          return true;
        }
        // tolerates: unreadable source-evidence directory keeps slow path active on next reconcile.
        return true;
      }
      const present = new Set(names);
      const activeKeys = new Set(eventKeys);
      for (const key of availableEvidenceStatKeys.keys()) {
        if (!activeKeys.has(key)) availableEvidenceStatKeys.delete(key);
      }
      let uncaptured = false;
      for (const dedupeKey of eventKeys) {
        const filename = `${dedupeKey}.json`;
        if (!present.has(filename)) {
          availableEvidenceStatKeys.delete(dedupeKey);
          uncaptured = true;
          continue;
        }
        const filePath = path.join(directory, filename);
        const fileStatKey = await regularFileStatKey(filePath);
        if (fileStatKey === null) {
          availableEvidenceStatKeys.delete(dedupeKey);
          uncaptured = true;
          continue;
        }
        if (availableEvidenceStatKeys.get(dedupeKey) === fileStatKey) continue;
        if (await isAvailableSourceArtifact(filePath, dedupeKey)) {
          availableEvidenceStatKeys.set(dedupeKey, fileStatKey);
        } else {
          availableEvidenceStatKeys.delete(dedupeKey);
          uncaptured = true;
        }
      }
      return uncaptured;
    };

  return {
    encodedRecords: new WeakMap(),

    async loadForRead(stateRoot) {
      const statKey = await indexFileStatKey(stateRoot);
      if (statKey !== null && cached !== null && cached.statKey === statKey) {
        return { state: cached.state, unknownKeys: [...cached.unknownKeys] };
      }
      if (statKey === null) {
        cached = null;
      }
      const loaded = await readState(stateRoot);
      if (statKey !== null) {
        const afterStatKey = await indexFileStatKey(stateRoot);
        if (afterStatKey === statKey) {
          cached = {
            statKey,
            state: loaded.state,
            unknownKeys: [...loaded.unknownKeys],
            settledEvidenceKey: null,
            lastReconcileQuietSnapshot: null,
          };
        } else {
          cached = null;
        }
      }
      return { state: loaded.state, unknownKeys: loaded.unknownKeys };
    },

    async checkQuietReconcile(input) {
      if (cached === null || cached.lastReconcileQuietSnapshot === null) return null;
      const snapshot = cached.lastReconcileQuietSnapshot;
      if (snapshot.hasUncapturedSourceEvidence) return null;
      const [
        indexKeyNow,
        catalogKeyNow,
        cutoverSigNow,
        evidenceKeyNow,
        sourceFingerprintsNow,
      ] = await Promise.all([
        indexFileStatKey(input.stateRoot),
        catalogStatKey(input.catalogFile),
        cutoverSignature(input.cutoverDirectory),
        sourceEvidenceStatKey(input.stateRoot),
        Promise.all(
          snapshot.sourceJournalFingerprints.map((entry) =>
            sourceJournalFingerprint(entry.runtimeRoot),
          ),
        ),
      ]);
      if (
        indexKeyNow === null ||
        indexKeyNow !== cached.statKey ||
        indexKeyNow !== snapshot.indexStatKey
      ) {
        cached = null;
        return null;
      }
      if (
        catalogKeyNow === null ||
        catalogKeyNow !== snapshot.catalogStatKey ||
        cutoverSigNow === null ||
        cutoverSigNow !== snapshot.cutoverSignature ||
        evidenceKeyNow === null ||
        evidenceKeyNow !== snapshot.sourceEvidenceStatKey
      ) {
        return null;
      }
      for (const [index, expected] of snapshot.sourceJournalFingerprints.entries()) {
        const current = sourceFingerprintsNow[index];
        if (
          current === undefined ||
          current === null ||
          current !== expected.fingerprint
        ) {
          return null;
        }
      }
      return {
        state: cached.state,
        unknownKeys: [...cached.unknownKeys],
        snapshot,
      };
    },

    async takeForReconcile(stateRoot) {
      if (cached === null || cached.settledEvidenceKey === null) return null;
      const { settledEvidenceKey, state, statKey, unknownKeys } = cached;
      const [indexKeyNow, evidenceKeyNow] = await Promise.all([
        indexFileStatKey(stateRoot),
        sourceEvidenceStatKey(stateRoot),
      ]);
      if (indexKeyNow !== statKey || evidenceKeyNow !== settledEvidenceKey) return null;
      return {
        state: {
          ...state,
          records: [...state.records],
          checkpoints: Object.fromEntries(
            Object.entries(state.checkpoints).map(([key, checkpoint]) => [
              key,
              { ...checkpoint },
            ]),
          ),
          expiredCursors: [...state.expiredCursors],
          expiredReferences: [...state.expiredReferences],
        },
        unknownKeys: [...unknownKeys],
        acceptedProjections: null,
      };
    },

    invalidate() {
      settledBefore = cached?.settledEvidenceKey ?? null;
      cached = null;
    },

    storeAfterPersist,

    async storeAfterReconcile(input) {
      let quietSnapshot: Omit<ReconcileQuietSnapshot, 'indexStatKey'> | null = null;
      const [postSourceEvidenceStatKey, uncaptured] = await Promise.all([
        sourceEvidenceStatKey(input.stateRoot),
        hasUncapturedSourceEvidence(input.stateRoot, input.state),
      ]);
      if (
        input.eligible &&
        input.catalogStatKey !== null &&
        input.cutoverSignature !== null &&
        postSourceEvidenceStatKey !== null
      ) {
        quietSnapshot = {
          catalogStatKey: input.catalogStatKey,
          cutoverSignature: input.cutoverSignature,
          sourceEvidenceStatKey: postSourceEvidenceStatKey,
          hasUncapturedSourceEvidence: uncaptured,
          sourceJournalFingerprints: input.sourceJournalFingerprints,
          catalogRevision: input.catalogRevision,
          inspectedSources: input.inspectedSources,
        };
      }
      await storeAfterPersist({
        stateRoot: input.stateRoot,
        state: input.state,
        unknownKeys: input.unknownKeys,
        settledEvidenceKey: uncaptured ? null : postSourceEvidenceStatKey,
        quietSnapshot,
      });
    },

    hasUncapturedSourceEvidence,
  };
}
