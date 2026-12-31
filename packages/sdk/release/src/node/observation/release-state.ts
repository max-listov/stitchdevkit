import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { sweepAtomicStaging, writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import {
  canonicalObservationIndex,
  type EncodedIndexRecords,
  encodeObservationIndex,
  parseObservationIndex,
} from '../release/index-codec.ts';
import {
  type ObservationSourceRecord,
  ObservationSourceRecordSchema,
} from './observation-source-evidence.ts';
import { indexFile } from './release-identity.ts';
import type { IndexState } from './release-state-schema.ts';

export const MAX_INDEX_BYTES = 64 * 1024 * 1024;

/**
 * An index that exists and was refused as this reader found it. `reason` is what a reader that
 * reports the refusal names; the message is prose for the operator.
 */
export class ObservationIndexRefusedError extends Error {
  readonly reason: 'observation-index-unreadable' | 'observation-index-invalid';

  constructor(
    reason: 'observation-index-unreadable' | 'observation-index-invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ObservationIndexRefusedError';
    this.reason = reason;
  }
}

function emptyState(): IndexState {
  return {
    schema: 'node-release-observation-index/v1',
    sequence: 0,
    records: [],
    checkpoints: {},
    expiredCursors: [],
    expiredReferences: [],
    logCursors: {},
    liveLogCursors: {},
    duplicates: 0,
  };
}

interface LoadedIndexState {
  state: IndexState;
  acceptedProjections: Map<string, ObservationSourceRecord>;
  /** Dotted paths of keys a newer writer left that this reader does not know. */
  unknownKeys: string[];
}

function unknownKeyPaths(issue: {
  path: PropertyKey[];
  keys: readonly string[];
}): string[] {
  const prefix = issue.path.map((segment) => String(segment)).join('.');
  return issue.keys.map((key) => (prefix ? `${prefix}.${key}` : key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutKey(value: unknown, path: PropertyKey[], key: string): unknown {
  if (path.length === 0) {
    if (!isRecord(value)) return value;
    const { [key]: _removed, ...rest } = value;
    return rest;
  }
  const [head, ...tail] = path;
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      index === Number(head) ? withoutKey(entry, tail, key) : entry,
    );
  }
  if (!isRecord(value)) return value;
  const name = String(head);
  if (!(name in value)) return value;
  return { ...value, [name]: withoutKey(value[name], tail, key) };
}

/**
 * An index document parsed, with the keys a newer writer left named and dropped.
 *
 * Bounded: each round removes at least one key, and the document is finite.
 */
export async function parseObservationIndexDocument(
  document: unknown,
): Promise<{ state: IndexState; unknownKeys: string[] }> {
  let candidate = document;
  const unknownKeys: string[] = [];
  for (let round = 0; round < 16; round += 1) {
    try {
      return {
        state: await parseObservationIndex(candidate),
        unknownKeys: unknownKeys.sort(),
      };
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      const unrecognized = error.issues.filter(
        (issue) => issue.code === 'unrecognized_keys',
      );
      if (unrecognized.length !== error.issues.length) throw error;
      for (const issue of unrecognized) {
        unknownKeys.push(...unknownKeyPaths(issue));
        for (const key of issue.keys) {
          candidate = withoutKey(candidate, [...issue.path], key);
        }
      }
    }
  }
  throw new ObservationIndexRefusedError(
    'observation-index-invalid',
    'Node release observation index carries unresolvable unknown keys',
  );
}

/** Exact bytes from one owned, bounded file handle, or null when the index is absent. */
export async function readIndexBytes(stateRoot: string): Promise<Buffer | null> {
  const handle = await open(
    indexFile(stateRoot),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile())
      throw new ObservationIndexRefusedError(
        'observation-index-unreadable',
        'Node release observation index is not a regular file',
      );
    if (metadata.size > MAX_INDEX_BYTES)
      throw new ObservationIndexRefusedError(
        'observation-index-unreadable',
        'Node release observation index is oversized',
      );
    const bytes = await handle.readFile();
    if (bytes.byteLength > MAX_INDEX_BYTES)
      throw new ObservationIndexRefusedError(
        'observation-index-unreadable',
        'Node release observation index is oversized',
      );
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * The node's own persisted state, read across versions rather than only at one.
 *
 * A key this reader does not know is evidence that something newer wrote here,
 * and it must not be fatal: the writers are a consumer's vendored engine and
 * the node's installed surface, they upgrade on different clocks, and one
 * additive field from the newer side used to kill every read of the lane for
 * every application on the node. Only unknown keys are tolerated — anything
 * else is still a hard failure, because a wrong *value* is corruption rather
 * than a version gap.
 *
 * The keys are dropped, not carried: a write-back by this reader persists what
 * this reader understands. That is the honest behaviour and the reason the
 * notice exists — the operator learns the state has a newer writer instead of
 * finding a field silently gone.
 */
export async function readState(
  stateRoot: string,
  options: { captureAcceptedProjections?: boolean } = {},
): Promise<LoadedIndexState> {
  const bytes = await readIndexBytes(stateRoot);
  if (bytes === null)
    return { state: emptyState(), unknownKeys: [], acceptedProjections: new Map() };
  const candidate: unknown = JSON.parse(bytes.toString('utf8'));
  const acceptedProjections = new Map<string, ObservationSourceRecord>();
  if (
    options.captureAcceptedProjections &&
    isRecord(candidate) &&
    Array.isArray(candidate.records)
  ) {
    for (const [index, record] of candidate.records.entries()) {
      if (index % 16 === 0) await setImmediate();
      if (
        !isRecord(record) ||
        record.kind !== 'event' ||
        typeof record.dedupeKey !== 'string' ||
        !isRecord(record.event)
      )
        continue;
      const projection = ObservationSourceRecordSchema.safeParse(record.event.event);
      if (projection.success) acceptedProjections.set(record.dedupeKey, projection.data);
    }
  }
  return {
    ...(await parseObservationIndexDocument(candidate)),
    acceptedProjections,
  };
}

/**
 * How many observation records the node keeps.
 *
 * The lane is a replayable journal, not an archive: a consumer reads it by
 * cursor and the contract already has a word for a cursor that has aged out
 * (`expired-cursor`, with the first cursor still available). The mechanism to
 * apply that was written and never called from anything but a test — measured on
 * a production node a month after install: 2102 records, 6.6 MB, zero expired
 * cursors, every byte of it revalidated and rewritten on a timer. At roughly
 * 3.3 KB a record this budget holds a few megabytes, which is far more history
 * than a consumer polling twice a second can fall behind.
 */
export const RETAINED_OBSERVATION_RECORDS = 1_000;
/**
 * Serialized byte ceiling for retained records in `index.json`.
 *
 * Lifecycle events with full `processActivation` evidence can weigh 30–50 KB each,
 * so a pure 1,000-record count ceiling lets `index.json` grow past 18–25 MB. Bounding
 * total retained record bytes to 4 MiB keeps cold loads and writes bounded while still
 * preserving a minimum window of recent records.
 */
export const RETAINED_OBSERVATION_INDEX_MAX_BYTES = 4 * 1024 * 1024;
export const MIN_RETAINED_OBSERVATION_RECORDS = 16;

/**
 * How many aged-out cursors and references are remembered by name.
 *
 * Remembering them is what turns "your cursor is old" into a typed answer rather
 * than a blank refusal, so the list earns its bytes — but it is a list, and a
 * list that only grows is the defect this budget exists to avoid repeating one
 * level down. Past the bound the oldest are forgotten, and a cursor nobody
 * remembers reads as unavailable rather than expired.
 */
const REMEMBERED_EXPIRED_ENTRIES = 4_096;

/** What a dropped record leaves behind: its cursor and every reference that answered through it. */
export interface RetiredRecord {
  cursor: string;
  references: string[];
}

export function retiredRecordOf(record: IndexState['records'][number]): RetiredRecord {
  if (record.kind !== 'event') return { cursor: record.cursor, references: [] };
  const liveReference =
    record.event.event.eventType === 'release.lifecycle/v1'
      ? record.event.event.payload.liveLogReference
      : null;
  return {
    cursor: record.event.cursor,
    references: [
      record.event.receiptReference,
      record.event.logReference,
      liveReference,
    ].filter((reference): reference is string => Boolean(reference)),
  };
}

/** Remember the retired records by name, so a reader holding one is answered `expired`. */
export function forgetRetiredRecords(
  state: IndexState,
  retired: readonly RetiredRecord[],
): void {
  for (const record of retired) {
    state.expiredCursors.push(record.cursor);
    state.expiredReferences.push(...record.references);
  }
  const expired = new Set(state.expiredReferences);
  state.logCursors = Object.fromEntries(
    Object.entries(state.logCursors).filter(
      ([, binding]) => !expired.has(binding.reference),
    ),
  );
  state.liveLogCursors = Object.fromEntries(
    Object.entries(state.liveLogCursors).filter(
      ([, binding]) => !expired.has(binding.reference),
    ),
  );
  if (state.expiredCursors.length > REMEMBERED_EXPIRED_ENTRIES) {
    state.expiredCursors.splice(
      0,
      state.expiredCursors.length - REMEMBERED_EXPIRED_ENTRIES,
    );
  }
  if (state.expiredReferences.length > REMEMBERED_EXPIRED_ENTRIES) {
    state.expiredReferences.splice(
      0,
      state.expiredReferences.length - REMEMBERED_EXPIRED_ENTRIES,
    );
  }
}

export interface RetainObservationRecordsResult {
  discarded: number;
  expiredSourceKeys: Set<string>;
}

/** Drop the oldest records past the record or byte budget, keeping their cursors answerable. */
export function retainObservationRecords(
  state: IndexState,
  retain: number,
  maxBytes: number = RETAINED_OBSERVATION_INDEX_MAX_BYTES,
): RetainObservationRecordsResult {
  let discardedCount: number;
  if (retain <= 0 || state.records.length === 0) {
    discardedCount = retain <= 0 ? state.records.length : 0;
  } else {
    const minKeep = Math.min(retain, MIN_RETAINED_OBSERVATION_RECORDS);
    let kept = 0;
    let accumulatedBytes = 0;
    for (let index = state.records.length - 1; index >= 0 && kept < retain; index -= 1) {
      const record = state.records[index];
      if (!record) continue;
      const recordBytes = Buffer.byteLength(JSON.stringify(record)) + (kept > 0 ? 1 : 0);
      if (kept >= minKeep && accumulatedBytes + recordBytes > maxBytes) break;
      accumulatedBytes += recordBytes;
      kept += 1;
    }
    discardedCount = Math.max(0, state.records.length - kept);
  }
  if (discardedCount === 0) {
    return { discarded: 0, expiredSourceKeys: new Set() };
  }
  const removed = state.records.splice(0, discardedCount);
  const retainedEventKeys = new Set<string>();
  for (const record of state.records) {
    if (record.kind === 'event') retainedEventKeys.add(record.dedupeKey);
  }
  const expiredSourceKeys = new Set<string>();
  for (const record of removed) {
    if (record.kind === 'event' && !retainedEventKeys.has(record.dedupeKey)) {
      expiredSourceKeys.add(record.dedupeKey);
    }
  }
  forgetRetiredRecords(state, removed.map(retiredRecordOf));
  return { discarded: removed.length, expiredSourceKeys };
}

/**
 * How old an abandoned staging file has to be before it is collected.
 *
 * The publication is atomic: `writeFileAtomic` stages the bytes in a `.stitchkit-<hex>.tmp`
 * file beside the index and renames it over the target, so a staging file exists only between
 * those two steps. A process killed in between leaves one behind, and nothing else picks it
 * up: measured on a live node, thirty-eight zero-length ones dating from three weeks earlier.
 * An hour is chosen so that no live write of another process can fall under it: that window is
 * four orders of magnitude longer than the write it must not interrupt, and the file it does
 * delete is by then the trace of a death nobody heard.
 */
const ABANDONED_STAGING_AGE_MS = 60 * 60 * 1_000;
/**
 * How often one process looks at all.
 *
 * Asked on every write, this would put a directory listing in front of every
 * published state — the same mistake this subsystem has already paid for twice,
 * where a read that learned nothing still cost a walk. Debris from a dead process
 * is not urgent; being cheap is.
 */
const TEMPORARY_SWEEP_INTERVAL_MS = 10 * 60 * 1_000;
export const lastTemporarySweep = new Map<string, number>();

/**
 * Collect abandoned staging files, and say so rather than only doing it.
 *
 * The name form and the sweep belong to the writer (`writeFileAtomic`), so the collector
 * cannot disagree with it about what an abandoned file looks like. Each one is the trace of a
 * process that died mid-publication, which is worth a line: a growing pile beside the working
 * file is both bytes and an unheard failure, and the pile eventually lands in somebody's
 * `readdir`.
 */
export async function collectAbandonedTemporaries(
  stateRoot: string,
  nowMs: number,
): Promise<number> {
  const swept = lastTemporarySweep.get(stateRoot);
  if (swept !== undefined && nowMs - swept < TEMPORARY_SWEEP_INTERVAL_MS) return 0;
  lastTemporarySweep.set(stateRoot, nowMs);
  const collected = (
    await sweepAtomicStaging({
      directory: stateRoot,
      olderThanMs: ABANDONED_STAGING_AGE_MS,
    })
  ).length;
  if (collected > 0) {
    console.log(
      `! collected ${collected} abandoned observation index temporar${collected === 1 ? 'y file' : 'y files'} in ${stateRoot}: each one is a publication that was interrupted`,
    );
  }
  return collected;
}

/** With `encoded`, only the records it does not have are validated and encoded; the bytes are the same. */
export async function writeState(
  stateRoot: string,
  state: IndexState,
  encoded?: EncodedIndexRecords,
): Promise<void> {
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  await collectAbandonedTemporaries(stateRoot, Date.now());
  const target = indexFile(stateRoot);
  const text =
    encoded === undefined
      ? await canonicalObservationIndex(await parseObservationIndex(state))
      : await encodeObservationIndex(state, encoded);
  const bytes = `${text}\n`;
  if (Buffer.byteLength(bytes) > MAX_INDEX_BYTES)
    throw new Error('Node release observation index is oversized');
  await writeFileAtomic(target, bytes, { mode: 0o640, durability: 'directory' });
}

/**
 * The one lock every reader and writer of the aggregate index holds.
 *
 * Its path is named here and nowhere else: a writer that locks a different file than the
 * readers does not exclude them, and nothing would say so.
 */
export function withObservationIndexLock<T>(
  stateRoot: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withKernelFileLock(path.join(stateRoot, '.index.lock'), action, signal);
}
