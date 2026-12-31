import { lstatSync, type Stats } from 'node:fs';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import {
  type ObservationJournalLayout,
  readObservationRecordJson,
} from '../node/observation/observation-journal-layout.ts';
import { PublicationPublisherSchema } from './publisher-contract.ts';

const RECORDS_READ_AT_ONCE = 64;

const TransitionStateSchema = z.enum(['running', 'verified', 'failed', 'superseded']);

/*
 * The part of a transition an observer draws. The ledger's own fold checks every field of a record
 * (release notes, evidence, tasks) and spends most of its time there: twelve seconds for a journal
 * whose files are read and decoded in half a second.
 */
const TransitionRecordSchema = z.object({
  eventType: z.literal('release.publication/v1'),
  invocationId: z.uuid(),
  occurredAt: UtcInstantSchema,
  sha: z.string().min(1),
  observation: ReleasePublicationIdentitySchema,
  payload: z.object({
    stage: z.string().min(1),
    state: TransitionStateSchema,
    transitionOrdinal: z.int().nonnegative(),
    plannedStages: z.array(z.string().min(1)).min(1),
    version: z.string().min(1),
    tag: z.string().nullable().default(null),
    durationMs: z.int().nonnegative().nullable().default(null),
    detail: z.string().optional(),
    attemptNumber: z.int().min(1).optional(),
    actor: ActorSchema.optional(),
    publisher: PublicationPublisherSchema.optional(),
    cwd: z.string().min(1).max(4096).nullable().optional(),
    publishedAt: UtcInstantSchema.optional(),
    pausedBefore: z.string().min(1).optional(),
    /** Only whether an observer of the registry wrote it: its content is the ledger's. */
    evidence: z.object({ coordination: z.unknown().optional() }).optional(),
  }),
});
const RecordTypeSchema = z.object({ eventType: z.string() });

type TransitionRecord = z.infer<typeof TransitionRecordSchema>;

export interface PublicationTransitionRead {
  readonly cursor: string;
  readonly invocationId: string;
  readonly occurredAt: string;
  readonly sha: string;
  readonly identity: TransitionRecord['observation'];
  readonly payload: TransitionRecord['payload'];
}

export type PublicationTransitionOutcome =
  | { readonly status: 'transition'; readonly transition: PublicationTransitionRead }
  /** Another event type, or a record retention removed after the listing. */
  | { readonly status: 'other' }
  | { readonly status: 'invalid'; readonly cursor: string; readonly detail: string };

async function readTransition(
  layout: ObservationJournalLayout,
  cursor: string,
): Promise<PublicationTransitionOutcome> {
  let value: unknown;
  try {
    const read = await readObservationRecordJson(layout, cursor);
    if (read.status === 'missing') return { status: 'other' };
    value = read.value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { status: 'invalid', cursor, detail: error.message };
  }
  const type = RecordTypeSchema.safeParse(value);
  if (type.success && type.data.eventType !== 'release.publication/v1')
    return { status: 'other' };
  const record = TransitionRecordSchema.safeParse(value);
  if (!record.success)
    return { status: 'invalid', cursor, detail: z.prettifyError(record.error) };
  const { invocationId, occurredAt, sha, observation, payload } = record.data;
  return {
    status: 'transition',
    transition: { cursor, invocationId, occurredAt, sha, identity: observation, payload },
  };
}

/** The named records of a publication journal, in the order they are named. */
export async function readPublicationTransitions(
  layout: ObservationJournalLayout,
  names: readonly string[],
): Promise<readonly PublicationTransitionOutcome[]> {
  return await mapConcurrently(names, {
    limit: RECORDS_READ_AT_ONCE,
    run: (name) => readTransition(layout, name.replace(/\.json$/, '')),
  });
}

/** Records kept decoded for the readers of the newest ones: the most one reading of a journal's tail opens, twice. */
const REMEMBERED_RECORDS = 4_096;
/** A file written this short a while ago may be written again without another time on it. */
const SETTLED_RECORD_MS = 1_000;

const remembered = new Map<
  string,
  { stamp: string; outcome: PublicationTransitionOutcome }
>();

/** The file as the disk knows it, or `null` when it is gone or was written a moment ago. */
function settledStamp(file: string): string | null {
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (Date.now() - stats.ctimeMs < SETTLED_RECORD_MS) return null;
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

/**
 * The same for a reader that asks for the newest records every few seconds: a record is opened and checked once,
 * and again only when its file is another one. A record retention removed is not in the listing, and one removed
 * after it is `other`, as for a reader that remembers nothing.
 */
export async function readRecentPublicationTransitions(
  layout: ObservationJournalLayout,
  names: readonly string[],
): Promise<readonly PublicationTransitionOutcome[]> {
  const files = names.map((name) => {
    const file = `${layout.entries}${path.sep}${name}`;
    const stamp = settledStamp(file);
    const known = remembered.get(file);
    return { name, file, stamp, known: known?.stamp === stamp ? known?.outcome : null };
  });
  const unknown = files.filter(({ known }) => !known);
  const read = await readPublicationTransitions(
    layout,
    unknown.map(({ name }) => name),
  );
  const outcomes = new Map(unknown.map(({ name }, index) => [name, read[index]]));
  return files.flatMap(({ name, file, stamp, known }) => {
    const outcome = known ?? outcomes.get(name);
    if (outcome === undefined) return [];
    remembered.delete(file);
    if (stamp !== null) remembered.set(file, { stamp, outcome });
    if (remembered.size > REMEMBERED_RECORDS) {
      const oldest = remembered.keys().next().value;
      if (oldest !== undefined) remembered.delete(oldest);
    }
    return [outcome];
  });
}
