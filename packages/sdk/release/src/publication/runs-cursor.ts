import { stat } from 'node:fs/promises';
import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  cursorOf,
  discardedThrough,
  type ObservationJournalLayout,
  observationJournalPageLimit,
  observationJournalTail,
  readObservationRecordJson,
  roots,
  sequenceOf,
} from '../node/observation/observation-journal-layout.ts';
import {
  type CursorResetReasonSchema,
  PUBLICATION_RUNS_PAGE_SCHEMA,
  type PublicationRunsPage,
} from './observation-contract.ts';

type CursorResetReason = z.infer<typeof CursorResetReasonSchema>;
const CHECKPOINT = /^v2-([0-9]{20})-([0-9a-f]{64})$/;

export function publicationCheckpoint(cursor: string, source: unknown): string {
  return `v2-${cursor.slice(3)}-${canonicalDigest(source)}`;
}

export function publicationOwnerCursor(cursor: string): string {
  const anchored = CHECKPOINT.exec(cursor);
  return anchored ? `v1-${anchored[1]}` : cursor;
}

type JournalBoundary = {
  headCursor: string | null;
  firstAvailableCursor: string | null;
};

export type PublicationCursorRefusal =
  | { status: 'expired-cursor'; firstAvailableCursor: string | null }
  | ({ status: 'cursor-reset'; reason: CursorResetReason } & JournalBoundary);

type PublicationCursorRequest = {
  root: string;
  cursor?: string | null;
  limit?: number;
};

export type OpenPublicationTail = JournalBoundary &
  PublicationCursorRequest & {
    status: 'ok';
    layout: ObservationJournalLayout;
    names: readonly string[];
    limit: number;
    cursor: string | null;
    ownerCursor: string | null;
    directory: string | null;
    discarded: number;
    digest?: string;
  };

export type PublicationTail = OpenPublicationTail | PublicationCursorRefusal;

export function publicationHeadPage(tail: PublicationTail): PublicationRunsPage | null {
  if (tail.status !== 'ok') return { schema: PUBLICATION_RUNS_PAGE_SCHEMA, ...tail };
  if (tail.names.length > 0) return null;
  return {
    status: 'ok',
    schema: PUBLICATION_RUNS_PAGE_SCHEMA,
    runs: [],
    nextCursor: tail.cursor,
    recordsRead: 0,
    complete: true,
  };
}

async function directoryRevision(directory: string): Promise<string | null> {
  try {
    const metadata = await stat(directory, { bigint: true });
    if (!metadata.isDirectory())
      throw new Error('Publication journal entries must be a directory');
    return `${metadata.dev}:${metadata.ino}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function reset(
  boundary: JournalBoundary,
  reason: CursorResetReason,
): PublicationCursorRefusal {
  return {
    status: 'cursor-reset',
    reason,
    headCursor: boundary.headCursor,
    firstAvailableCursor: boundary.firstAvailableCursor,
  };
}

/** A changed directory or retention boundary invalidates the in-flight view. */
async function publicationTailChanged(tail: OpenPublicationTail): Promise<boolean> {
  const [directory, discarded] = await Promise.all([
    directoryRevision(tail.layout.entries),
    discardedThrough(tail.layout),
  ]);
  return discarded !== tail.discarded || directory !== tail.directory;
}

async function anchorRefusal(
  tail: OpenPublicationTail,
): Promise<PublicationCursorRefusal | null> {
  const { digest } = tail;
  if (tail.ownerCursor === null) return null;
  const sequence = sequenceOf(tail.ownerCursor);
  if (tail.headCursor === null || sequence > sequenceOf(tail.headCursor))
    return reset(tail, 'ahead-of-head');
  if (digest === undefined) return reset(tail, 'unverified-cursor');
  const read = await readObservationRecordJson(tail.layout, tail.ownerCursor);
  if (read.status === 'missing') return reset(tail, 'anchor-missing');
  const record = read.value;
  if (
    record === null ||
    typeof record !== 'object' ||
    !('cursor' in record) ||
    record.cursor !== tail.ownerCursor ||
    !('schemaVersion' in record) ||
    record.schemaVersion !== 1
  )
    throw new Error(`Publication journal record is unreadable: ${tail.ownerCursor}`);
  if (digest !== undefined && digest !== canonicalDigest(record))
    return reset(tail, 'anchor-changed');
  return null;
}

/** Reconfirm the anchor after a nonempty page, including an in-place atomic replacement. */
export async function publicationTailRefusal(
  tail: OpenPublicationTail,
): Promise<PublicationCursorRefusal | null> {
  const refusal = await anchorRefusal(tail);
  return (
    refusal ??
    ((await publicationTailChanged(tail)) ? reset(tail, 'journal-changed') : null)
  );
}

/** Confirm position before either the SDK or the CLI may say it has reached the head. */
export async function openPublicationTail(
  input: PublicationCursorRequest,
): Promise<PublicationTail> {
  const tail = await openObservedTail(input);
  return publicationJournalChanged(tail) ? openObservedTail(input) : tail;
}

export function publicationJournalChanged(outcome: {
  status: string;
  reason?: string;
}): boolean {
  return outcome.status === 'cursor-reset' && outcome.reason === 'journal-changed';
}

async function openObservedTail(
  input: PublicationCursorRequest,
): Promise<PublicationTail> {
  const limit = observationJournalPageLimit(input.limit);
  const layout = roots(input.root);
  const cursor = input.cursor ?? null;
  const ownerCursor = cursor === null ? null : publicationOwnerCursor(cursor);
  const directory = await directoryRevision(layout.entries);
  const tail = await observationJournalTail(layout, ownerCursor);
  if (tail.status !== 'ok') return tail;
  const opened = {
    ...tail,
    root: input.root,
    layout,
    limit,
    cursor,
    ownerCursor,
    directory,
    digest: cursor === null ? undefined : CHECKPOINT.exec(cursor)?.[2],
  };
  const refusal = await publicationTailRefusal(opened);
  if (refusal !== null) return refusal;
  const previous = ownerCursor === null ? tail.discarded : sequenceOf(ownerCursor);
  for (let index = 0; index < Math.min(tail.names.length, limit); index++) {
    const expected = cursorOf(previous + index + 1);
    if (tail.names[index] !== `${expected}.json`)
      throw new Error(`Publication journal retained record is missing: ${expected}`);
  }
  return opened;
}
