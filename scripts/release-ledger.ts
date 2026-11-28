#!/usr/bin/env bun
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type CanonicalReleaseTransactionEvent,
  CanonicalReleaseTransactionEventSchema,
  type CanonicalReleaseTransactionReadOutcome,
} from 'stitchdevkit';
import {
  appendObservationEvent,
  defaultPublicationRoot,
  describePublicationRun,
  projectPublicationEventsFromTransaction,
  readPublicationRuns,
} from 'stitchdevkit/release';
import { z } from 'zod';
import {
  ObservationEventInputSchema,
  type ObservationJournalRecord,
  readObservationEventById,
} from '../packages/sdk/release/src/node/observation/observation-journal.ts';
import { ReleaseOwnerProfileSchema } from './release-transaction/contract.ts';
import { readRootOwnedFile } from './release-transaction/io.ts';
import { createCanonicalReleaseObservationStore } from './release-transaction/observation.ts';
import { publicationIdentityFromDeclaration } from './release-transaction/publication-identity.ts';

/**
 * Repair or backfill this project's historical releases on the shared page.
 *
 * The canonical transaction has recorded nine stages with timestamps, a run id,
 * a version and a commit since the day it was written — in a lane of its own
 * that the ledger never read. So this project asked its consumers to publish
 * their runs somewhere it did not publish its own, which is the one thing a
 * tool cannot ask.
 *
 * New transactions project each persisted transition directly. This command
 * remains for history written before that boundary. It claims nothing new:
 * every field comes from an event the transaction already wrote, and running
 * it twice appends nothing the second time because the event id is a digest of
 * the run, the stage and the state.
 */
const OWNER_PROFILE = '/etc/stitchdevkit/release-owner.json';

export async function runReleaseLedger(
  argv: string[],
  write: (value: string) => void = console.log,
): Promise<number> {
  const readOnly = argv.includes('--read');
  const rootIndex = argv.indexOf('--root');
  const root = path.resolve(
    rootIndex >= 0 ? (argv[rootIndex + 1] ?? '') : defaultPublicationRoot(),
  );
  if (readOnly) {
    const page = await readPublicationRuns({ root });
    write(
      page.status === 'ok'
        ? page.runs.map(describePublicationRun).join('\n') ||
            'no publication runs recorded — a run is written by the pipeline that publishes it'
        : JSON.stringify(page),
    );
    return 0;
  }
  const profile = ReleaseOwnerProfileSchema.parse(
    JSON.parse(await readRootOwnedFile(OWNER_PROFILE, 65_536)),
  );
  const store = createCanonicalReleaseObservationStore({ stateRoot: profile.stateRoot });
  /*
   * Paged, because the lane is bounded per read and the ledger wants the whole
   * history. Asking for more than a page in one call is refused by the reader —
   * which is how this was found: the unit test could not reach this branch, the
   * branch needs a root-owned profile, and the first real run refused with a
   * schema error rather than doing anything.
   */
  const events: CanonicalReleaseTransactionEvent[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page += 1) {
    const outcome: CanonicalReleaseTransactionReadOutcome = await store.read({
      limit: 100,
      after,
      /*
       * Once for the walk, not once a page. Reconciliation passes over every
       * version directory in the state root — measured at forty to fifty
       * seconds against fifty-six of them — so paging the whole lane spent five
       * minutes repeating the same pass and never finished. Anything appended
       * during the walk sits after the cursor and is read by the next one.
       */
      reconcile: page === 0,
    });
    if (outcome.status !== 'ok') {
      console.error(`canonical transaction lane is unreadable: ${outcome.status}`);
      return 1;
    }
    events.push(
      ...outcome.events.map((raw) => CanonicalReleaseTransactionEventSchema.parse(raw)),
    );
    if (!outcome.nextCursor) break;
    after = outcome.nextCursor;
  }
  return appendProjectedRuns({ root, events, write });
}

/**
 * The projection and the append, apart from where the events came from.
 *
 * Reading the canonical lane needs a root-owned profile, which is exactly the
 * part a test cannot have and exactly the part with no decisions in it. What is
 * left here is every decision: which identity these runs carry, and that saying
 * the same thing twice writes once.
 *
 * `appended` is what says whether the journal moved: the transitions this run wrote,
 * zero when every projected transition was already recorded. `lastCursor` names the
 * last transition group, recorded now or before, so it stays the same across a run
 * that wrote a hundred records and the run after it that wrote none.
 */
export async function appendProjectedRuns(input: {
  root: string;
  events: ReadonlyArray<{
    invocationId: string;
    version: string;
    candidateSha: string;
    stage: string;
    occurredAt: string;
    plannedStages: readonly string[];
    terminalOutcome: string | null;
  }>;
  write?: (value: string) => void;
  /** The checkout whose declaration names the project; defaults to this one. */
  repositoryRoot?: string;
}): Promise<number> {
  const { root, events } = input;
  const write = input.write ?? console.log;
  const projected = projectPublicationEventsFromTransaction({
    identity: await publicationIdentityFromDeclaration(
      input.repositoryRoot ?? path.resolve(import.meta.dir, '..'),
    ),
    events,
  });
  /*
   * One lookup per transition, by its id, and never a read of the whole ledger: reading it back
   * before each event once made a lane of five hundred transitions never finish. Observations of
   * one transition share an id and are grouped first, because the journal holds one record per id.
   */
  const transitions = Map.groupBy(projected, (event) => event.eventId);
  let cursor: string | null = null;
  let earlierForm = 0;
  let appended = 0;
  for (const observed of transitions.values()) {
    const recorded = await alreadyRecorded(root, observed);
    if (recorded?.earlierForm) earlierForm += 1;
    const [first] = observed;
    let record = recorded?.record;
    if (!record && first) {
      record = await appendObservationEvent(root, first);
      appended += 1;
    }
    if (record) cursor = record.cursor;
  }
  write(
    JSON.stringify({
      schema: 'release-ledger/v1',
      projected: projected.length,
      transitions: transitions.size,
      recordedInAnEarlierForm: earlierForm,
      appended,
      lastCursor: cursor,
    }),
  );
  return 0;
}

/** What a transition is, as opposed to what one producer or another knew about it. */
const TransitionFactsSchema = z.object({
  eventType: z.string(),
  invocationId: z.string(),
  occurredAt: z.string(),
  sha: z.string(),
  payload: z.object({
    version: z.string(),
    tag: z.string(),
    stage: z.string(),
    state: z.string(),
    transitionOrdinal: z.number(),
    plannedStages: z.array(z.string()),
  }),
});

/**
 * The transition as the journal already holds it, in whatever form it was written.
 *
 * The event id is a digest of the run, the stage and the state, so a transition keeps its id while
 * every record of it differs around that: this project's publication identity was renamed; the
 * transaction that published a release wrote what it knew then, such as the release intent, which
 * the canonical lane this command reads does not keep; later projections add fields, such as the
 * release content, that an early record never carried; and early transactions wrote some
 * transitions twice, milliseconds apart, so one id can stand for several observations. This command
 * is a second, poorer reading of history, and appending it over the record is refused by the journal
 * as a source evidence collision, while rewriting the record would rewrite history.
 *
 * So the record is the same transition when it states the same facts of the transition as one of
 * the observations — the run, the commit, the moment, the version, the stage, the state, its place
 * in the plan — and it is left as written. A record that states different facts is a collision, and
 * the run stops on it.
 */
async function alreadyRecorded(
  root: string,
  observed: readonly unknown[],
): Promise<{ record: ObservationJournalRecord; earlierForm: boolean } | null> {
  const projections = observed.map((event) => ObservationEventInputSchema.parse(event));
  const [first] = projections;
  if (first === undefined) return null;
  const existing = await readObservationEventById(root, first.eventId);
  if (existing === null) return null;
  const facts = TransitionFactsSchema.parse(existing);
  const same = projections.find((projection) =>
    isDeepStrictEqual(TransitionFactsSchema.parse(projection), facts),
  );
  if (same === undefined)
    throw new Error(
      `Observation source evidence collision: ${first.eventId} is recorded with facts no observation of it states: ${JSON.stringify(facts)}`,
    );
  const { cursor: _cursor, schemaVersion: _version, ...recorded } = existing;
  return { record: existing, earlierForm: !isDeepStrictEqual(recorded, same) };
}

if (import.meta.main) {
  process.exit(await runReleaseLedger(Bun.argv.slice(2)));
}
