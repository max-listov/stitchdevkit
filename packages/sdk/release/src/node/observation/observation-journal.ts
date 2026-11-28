import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import {
  canonicalJson,
  GitShaSchema,
  mkdirExactMode,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import { syncDirectory } from '../../../../src/sync-directory.ts';
import { ReleaseRunIdentitySchema } from '../../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../../engine/schema-core.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import { ObservationJournalCursorSchema } from './journal-cursor.ts';
import {
  cursorOf,
  discardedThrough,
  entryNames,
  type ObservationJournalLayout,
  observationJournalPageLimit,
  observationJournalTail,
  readObservationRecordJson,
  roots,
  sequenceOf,
} from './observation-journal-layout.ts';
import {
  type ObservationSourceRecord,
  ObservationSourceRecordSchema,
  observationSourceDigest,
} from './observation-source-evidence.ts';

/** An append that cannot take the journal lock in this long reports the contention. */
const OBSERVATION_JOURNAL_LOCK_WAIT_MS = 10_000;

export const ObservationEventInputSchema = z.object({
  eventId: z.string().min(1).max(200),
  eventType: z.string().regex(/^[a-z][a-z0-9.-]*\/v[1-9][0-9]*$/),
  occurredAt: UtcInstantSchema,
  observation: ReleaseRunIdentitySchema,
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid().nullable(),
  sha: GitShaSchema,
  payload: z.record(z.string(), z.unknown()),
});
export type ObservationEventInput = z.infer<typeof ObservationEventInputSchema>;

export const ObservationJournalRecordSchema = ObservationEventInputSchema.extend({
  schemaVersion: z.literal(1),
  cursor: ObservationJournalCursorSchema,
});
export type ObservationJournalRecord = z.infer<typeof ObservationJournalRecordSchema>;

type ObservationJournalPage =
  | {
      status: 'ok';
      records: ObservationJournalRecord[];
      /** Full owner JSON, including fields unknown to this reader's SDK. */
      sourceRecords: ObservationSourceRecord[];
      nextCursor: string | null;
      /**
       * Whether this page is the whole tail after the cursor.
       *
       * It exists because `nextCursor` cannot answer it and was being read as if
       * it could: the cursor returned is the last record's, so it is non-null on
       * the final page too. A reader comparing it against null concludes that
       * more remain, forever; a reader ignoring it reads a bounded window as the
       * ledger. One of those happened — a page of fifty records folded into eight
       * runs, and the eight were reported to another project as the whole journal
       * of two and a half thousand records.
       */
      complete: boolean;
    }
  | { status: 'expired-cursor'; firstAvailableCursor: string | null }
  | { status: 'corrupt-record'; cursor: string; detail: string };

type ObservationJournalRecordRead =
  | {
      status: 'ok';
      record: ObservationJournalRecord;
      sourceRecord: ObservationSourceRecord;
    }
  | { status: 'expired-retention' }
  | { status: 'not-found' }
  | { status: 'corrupt-record'; cursor: string };

async function writeAtomicJson(
  target: string,
  value: unknown,
  options: { durability?: 'directory' } = {},
): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${canonicalJson(value)}\n`, { mode: 0o644, ...options });
}

export async function withObservationJournalLock<T>(
  root: string,
  action: () => Promise<T>,
): Promise<T> {
  return withKernelFileLock(
    roots(root).lock,
    action,
    undefined,
    OBSERVATION_JOURNAL_LOCK_WAIT_MS,
  );
}

/** Atomic, process-serialized and idempotent append. */
export async function appendObservationEvent(
  runtimeRoot: string,
  input: ObservationEventInput,
): Promise<ObservationJournalRecord> {
  return (await appendObservationEventOutcome(runtimeRoot, input)).record;
}

/**
 * The same append, saying whether it wrote: `created` is false when the journal already held
 * this exact event and returned its record, which is how a writer that delivers again tells a
 * repeat from a first delivery without reading the journal itself.
 */
export async function appendObservationEventOutcome(
  runtimeRoot: string,
  input: ObservationEventInput,
): Promise<{ record: ObservationJournalRecord; created: boolean }> {
  const source = ObservationSourceRecordSchema.parse(JSON.parse(canonicalJson(input)));
  const event = ObservationEventInputSchema.parse(source);
  if ('cursor' in source || 'schemaVersion' in source)
    throw new Error('Observation append input cannot allocate its own journal cursor');
  const layout = roots(runtimeRoot);
  return withObservationJournalLock(runtimeRoot, async () => {
    await mkdirExactMode(layout.entries, { mode: 0o750, recursive: true });
    await mkdirExactMode(layout.ids, { mode: 0o750, recursive: true });
    const idKey = sha256Hex(event.eventId);
    const idPath = path.join(layout.ids, `${idKey}.json`);
    const idText = await readFile(idPath, 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    const existingCursor =
      idText === null
        ? null
        : z
            .object({ eventId: z.literal(event.eventId), cursor: z.string() })
            .parse(JSON.parse(idText)).cursor;
    /* A compacted record leaves its id behind: the event is appended again under a new cursor. */
    const stored =
      existingCursor === null
        ? null
        : await readObservationRecordJson(layout, existingCursor);
    if (existingCursor !== null && stored?.status === 'ok') {
      const original = ObservationSourceRecordSchema.parse(stored.value);
      const existing = ObservationJournalRecordSchema.parse(original);
      if (existing.eventId !== event.eventId || existing.cursor !== existingCursor)
        throw new Error(
          `Observation event id points to a different record: ${event.eventId}`,
        );
      const { schemaVersion: _schemaVersion, cursor: _cursor, ...body } = original;
      if (observationSourceDigest(body) !== observationSourceDigest(source))
        throw new Error(`Observation source evidence collision: ${event.eventId}`);
      return { record: existing, created: false };
    }
    const names = await entryNames(layout.entries);
    const last = names.at(-1)?.slice(0, -5);
    /* A compacted journal keeps counting where retention stopped, so a cursor is never reused. */
    const cursor = cursorOf(
      Math.max(last ? sequenceOf(last) : 0, await discardedThrough(layout)) + 1,
    );
    const original = {
      ...source,
      schemaVersion: 1,
      cursor,
    };
    const record = ObservationJournalRecordSchema.parse(original);
    await writeAtomicJson(path.join(layout.entries, `${cursor}.json`), original);
    await writeAtomicJson(idPath, { eventId: event.eventId, cursor });
    return { record, created: true };
  });
}

export async function readObservationJournal(input: {
  runtimeRoot: string;
  afterCursor?: string | null;
  limit?: number;
}): Promise<ObservationJournalPage> {
  const layout = roots(input.runtimeRoot);
  const limit = observationJournalPageLimit(input.limit);
  const tail = await observationJournalTail(layout, input.afterCursor ?? null);
  if (tail.status === 'expired-cursor') return tail;
  const page = await readSelectedObservationRecords(
    layout,
    tail.names,
    limit,
    input.afterCursor ?? null,
  );
  if (page.status !== 'ok') return page;
  const { rawLast: _rawLast, ...result } = page;
  return result;
}

type SelectedObservationRecords =
  | (Extract<ObservationJournalPage, { status: 'ok' }> & { rawLast: unknown })
  | Extract<ObservationJournalPage, { status: 'corrupt-record' }>;

/* A window keeps descriptor checks overlapping without opening a whole page at once. */
const OBSERVATION_RECORD_READ_WINDOW = 12;

async function readSelectedRecord(
  layout: ObservationJournalLayout,
  name: string,
): Promise<
  | ({ status: 'ok'; raw: unknown } & ReturnType<typeof decodeRecord>)
  | Extract<ObservationJournalPage, { status: 'corrupt-record' }>
> {
  const cursor = name.slice(0, -5);
  try {
    const read = await readObservationRecordJson(layout, cursor);
    if (read.status === 'missing') throw new Error('Observation record disappeared');
    return {
      status: 'ok',
      ...decodeRecord(read.value, cursor),
      raw: read.value,
    };
  } catch (error) {
    return {
      status: 'corrupt-record',
      cursor,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function decodeRecord(value: unknown, cursor: string) {
  const sourceRecord = ObservationSourceRecordSchema.parse(value);
  const record = ObservationJournalRecordSchema.parse(sourceRecord);
  if (record.cursor !== cursor)
    throw new Error('Observation record cursor differs from its filename');
  return { record, sourceRecord };
}

/** Decode the selected records of a journal view whose starting cursor was already checked. */
export async function readSelectedObservationRecords(
  layout: ObservationJournalLayout,
  matching: readonly string[],
  limit: number,
  afterCursor: string | null,
): Promise<SelectedObservationRecords> {
  const selected = matching.slice(0, limit);
  const records: ObservationJournalRecord[] = [];
  const sourceRecords: ObservationSourceRecord[] = [];
  let rawLast: unknown;
  for (let start = 0; start < selected.length; start += OBSERVATION_RECORD_READ_WINDOW) {
    const batch = selected.slice(start, start + OBSERVATION_RECORD_READ_WINDOW);
    const decoded = await Promise.all(
      batch.map((name) => readSelectedRecord(layout, name)),
    );
    for (const read of decoded) {
      if (read.status !== 'ok') return read;
      records.push(read.record);
      sourceRecords.push(read.sourceRecord);
      rawLast = read.raw;
    }
  }
  return {
    status: 'ok',
    records,
    sourceRecords,
    rawLast,
    nextCursor: records.at(-1)?.cursor ?? afterCursor,
    complete: selected.length === matching.length,
  };
}

/** Read exactly one opaque cursor without allowing a caller-selected path or scan. */
export async function readObservationJournalRecord(input: {
  runtimeRoot: string;
  cursor: string;
}): Promise<ObservationJournalRecordRead> {
  const layout = roots(input.runtimeRoot);
  const sequence = sequenceOf(input.cursor);
  if (sequence <= (await discardedThrough(layout))) {
    return { status: 'expired-retention' };
  }
  try {
    const read = await readObservationRecordJson(layout, input.cursor);
    if (read.status === 'missing') return { status: 'not-found' };
    return { status: 'ok', ...decodeRecord(read.value, input.cursor) };
  } catch {
    return { status: 'corrupt-record', cursor: input.cursor };
  }
}

/** Resolve the retained idempotency record in O(1); compacted events return null. */
export async function readObservationEventById(
  runtimeRoot: string,
  eventId: string,
): Promise<ObservationJournalRecord | null> {
  const validatedId = z.string().min(1).max(200).parse(eventId);
  const layout = roots(runtimeRoot);
  const idKey = sha256Hex(validatedId);
  try {
    const pointer = z
      .object({ eventId: z.literal(validatedId), cursor: z.string() })
      .parse(JSON.parse(await readFile(path.join(layout.ids, `${idKey}.json`), 'utf8')));
    const result = await readObservationJournalRecord({
      runtimeRoot,
      cursor: pointer.cursor,
    });
    if (result.status === 'ok') {
      if (result.record.eventId !== validatedId)
        throw new Error(
          `Observation event id points to a different record: ${validatedId}`,
        );
      return result.record;
    }
    if (result.status === 'expired-retention' || result.status === 'not-found') {
      return null;
    }
    throw new Error(`Observation event id points to a corrupt record: ${validatedId}`);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function compactObservationJournal(
  input: { runtimeRoot: string } & (
    | { retain: number; throughCursor?: never }
    | { throughCursor: string; retain?: never }
  ),
): Promise<{ removed: number; discardedThrough: string | null }> {
  const through =
    input.throughCursor === undefined ? null : sequenceOf(input.throughCursor);
  const retain =
    through === null ? z.number().int().min(0).max(100_000).parse(input.retain) : 0;
  const layout = roots(input.runtimeRoot);
  return withObservationJournalLock(input.runtimeRoot, async () => {
    const names = await entryNames(layout.entries);
    const counted = names.at(Math.max(0, names.length - retain) - 1);
    const target =
      through ??
      (names.length > retain && counted ? sequenceOf(counted.slice(0, -5)) : 0);
    const previous = await discardedThrough(layout);
    const boundary = Math.max(previous, target);
    const removedNames = names.filter(
      (name) => sequenceOf(name.slice(0, -5)) <= boundary,
    );
    /* Publish the monotonic boundary durably before unlink: a crash cannot reuse a retired cursor. */
    if (boundary > previous) {
      await writeAtomicJson(
        layout.retention,
        {
          schemaVersion: 1,
          discardedThrough: boundary,
          updatedAt: new Date().toISOString(),
        },
        { durability: 'directory' },
      );
    }
    for (const name of removedNames) await unlink(path.join(layout.entries, name));
    if (removedNames.length) await syncDirectory(layout.entries);
    return {
      removed: removedNames.length,
      discardedThrough:
        removedNames.length || through !== null ? cursorOf(boundary) : null,
    };
  });
}
