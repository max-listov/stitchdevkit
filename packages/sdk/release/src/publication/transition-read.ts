import { mapConcurrently } from 'stitchkit/primitives';
import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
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
