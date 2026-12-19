import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../../../src/bounded-file.ts';
import { CANONICAL_JSON_LIMITS } from '../../../../src/canonical-json-policy.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { settledDirectoryFingerprint } from '../../system/settled-directory.ts';
import {
  OBSERVATION_JOURNAL_CURSOR_PATTERN,
  OBSERVATION_JOURNAL_CURSOR_WIDTH,
} from './journal-cursor.ts';

/*
 * Where the observation journal keeps its records, and how a cursor names one.
 *
 * Apart from the journal itself because a reader that only has to learn whether
 * anything follows a cursor needs these and nothing of the journal's schemas: a
 * poll at the head of the ledger is the common case, and it was paying for every
 * record schema to answer that there are none.
 */

const RetentionStateSchema = z.object({
  schemaVersion: z.literal(1),
  discardedThrough: z.number().int().nonnegative(),
  updatedAt: UtcInstantSchema,
});

export function roots(root: string) {
  const journalRoot = path.join(root, 'state/runtime/observation');
  return {
    journalRoot,
    entries: path.join(journalRoot, 'entries'),
    ids: path.join(journalRoot, 'ids'),
    lock: path.join(journalRoot, '.append.lock'),
    retention: path.join(journalRoot, 'retention.json'),
  };
}

export function cursorOf(sequence: number): string {
  return `v1-${String(sequence).padStart(OBSERVATION_JOURNAL_CURSOR_WIDTH, '0')}`;
}

export function sequenceOf(cursor: string): number {
  const match = OBSERVATION_JOURNAL_CURSOR_PATTERN.exec(cursor);
  if (!match?.[1]) throw new Error(`Invalid observation cursor: ${cursor}`);
  const sequence = Number(match[1]);
  if (!Number.isSafeInteger(sequence))
    throw new Error(`Unsafe observation cursor: ${cursor}`);
  return sequence;
}

const PageLimitSchema = z.number().int().min(1).max(500);

export function observationJournalPageLimit(limit: number | undefined): number {
  return PageLimitSchema.parse(limit ?? 100);
}

export async function entryNames(entries: string): Promise<string[]> {
  try {
    return (await readdir(entries))
      .filter((name) => /^v1-[0-9]{20}\.json$/.test(name))
      .sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/**
 * The record names of a journal's `entries/` as its readers see them, listed again only when the
 * directory moved (`settledDirectoryFingerprint`). The event indexer and the snapshot each ask for
 * the tail of the publication journal on every poll, and on a publishing machine that directory
 * holds thirteen thousand names: a listing, a filter and a sort of all of them, a tenth of the
 * read service's time. Writers list under their lock with `entryNames` and never read this.
 */
export async function settledEntryNames(
  entries: string,
  nowMs: number,
): Promise<readonly string[]> {
  const fingerprint = await settledDirectoryFingerprint(entries, nowMs);
  const cached = listedEntries.get(entries);
  if (fingerprint !== null && cached?.fingerprint === fingerprint) return cached.names;
  const names = await entryNames(entries);
  listedEntries.delete(entries);
  if (fingerprint !== null) {
    listedEntries.set(entries, { fingerprint, names });
    if (listedEntries.size > 16) {
      const oldest = listedEntries.keys().next().value;
      if (oldest !== undefined) listedEntries.delete(oldest);
    }
  }
  return names;
}

const listedEntries = new Map<
  string,
  { fingerprint: string; names: readonly string[] }
>();

export async function discardedThrough(
  layout: ObservationJournalLayout,
): Promise<number> {
  const bytes = await readBoundedRegularFileOrNull(layout.retention);
  return bytes === null
    ? 0
    : RetentionStateSchema.parse(JSON.parse(bytes)).discardedThrough;
}

/* The index of the first name ordered after `name`, by binary search. */
function firstAfter(names: readonly string[], name: string): number {
  let low = 0;
  let high = names.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((names[middle] ?? '') <= name) low = middle + 1;
    else high = middle;
  }
  return low;
}

export type ObservationJournalLayout = ReturnType<typeof roots>;

export async function readObservationRecordJson(
  layout: ObservationJournalLayout,
  cursor: string,
): Promise<{ status: 'missing' } | { status: 'ok'; value: unknown }> {
  sequenceOf(cursor);
  const bytes = await readBoundedRegularFileOrNull(
    path.join(layout.entries, `${cursor}.json`),
    CANONICAL_JSON_LIMITS.maxBytes + 1, // A stored record includes a trailing newline.
  );
  return bytes === null
    ? { status: 'missing' }
    : { status: 'ok', value: JSON.parse(bytes) };
}

export function journalHeadCursor(
  names: readonly string[],
  discarded: number,
): string | null {
  const last = names.at(-1)?.slice(0, -5);
  const head = Math.max(last === undefined ? 0 : sequenceOf(last), discarded);
  return head > 0 ? cursorOf(head) : null;
}

type ObservationJournalTail =
  | {
      status: 'ok';
      names: string[];
      headCursor: string | null;
      firstAvailableCursor: string | null;
      discarded: number;
    }
  | { status: 'expired-cursor'; firstAvailableCursor: string | null };

/**
 * The record files after a cursor, or the refusal of a cursor retention passed.
 *
 * The one statement of which records follow a cursor: the journal's page reads
 * these files, and a reader asking only whether there are any stops here.
 */
export async function observationJournalTail(
  layout: ObservationJournalLayout,
  afterCursor: string | null,
  nowMs: () => number = Date.now,
): Promise<ObservationJournalTail> {
  const after = afterCursor ? sequenceOf(afterCursor) : 0;
  const discarded = await discardedThrough(layout);
  const all = await settledEntryNames(layout.entries, nowMs());
  const first = firstAfter(all, `${cursorOf(discarded)}.json`);
  const firstAvailableCursor = all[first]?.slice(0, -5) ?? null;
  if (after > 0 && after <= discarded) {
    return { status: 'expired-cursor', firstAvailableCursor };
  }
  return {
    status: 'ok',
    /*
     * Names are one fixed width and sorted, so the first one past the cursor's
     * own name starts the tail: a search, not a parse of every name in the
     * journal, which on a live node was four thousand of them per poll.
     */
    names: all.slice(Math.max(first, firstAfter(all, `${cursorOf(after)}.json`))),
    headCursor: journalHeadCursor(all, discarded),
    firstAvailableCursor,
    discarded,
  };
}
