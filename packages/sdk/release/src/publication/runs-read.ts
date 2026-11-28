import { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import { readSelectedObservationRecords } from '../node/observation/observation-journal.ts';
import {
  assertReleaseContentIdentity,
  producerNotDeclared,
} from '../release/content-contract.ts';
import {
  PUBLICATION_RUNS_PAGE_SCHEMA,
  type PublicationRun,
  PublicationRunSchema,
  type PublicationRunSearch,
  PublicationRunSearchSchema,
  type PublicationRunsPage,
  PublicationRunsPageSchema,
  ReleasePublicationEventPayloadSchema,
} from './observation-contract.ts';
import {
  type OpenPublicationTail,
  openPublicationTail,
  type PublicationTail,
  publicationCheckpoint,
  publicationHeadPage,
  publicationJournalChanged,
  publicationTailRefusal,
} from './runs-cursor.ts';

/**
 * The sum of what was measured, or nothing.
 *
 * A partial sum presented as the run's duration is the shape this codebase
 * refuses elsewhere: it looks like an answer and is one only when every stage
 * happened to be instrumented.
 */
function totalDuration(
  stages: ReadonlyArray<{ durationMs: number | null }>,
): number | null {
  if (stages.some((entry) => entry.durationMs === null)) return null;
  return stages.reduce((total, entry) => total + (entry.durationMs ?? 0), 0);
}

/**
 * Fold the journal's transitions back into runs.
 *
 * A run is what an operator reads; transitions are how it was recorded. The
 * fold is here rather than in whatever draws the page so that two readers
 * cannot disagree about when a run is finished.
 */
export async function readPublicationRuns(input: {
  root: string;
  cursor?: string | null;
  limit?: number;
  /** Authority decisions refuse malformed publication records instead of omitting them. */
  strict?: boolean;
}): Promise<PublicationRunsPage> {
  return readPublicationRunsFromTail(await openPublicationTail(input), input.strict);
}

/** Share the view already inspected by the CLI's early poll. */
export async function readPublicationRunsFromTail(
  tail: PublicationTail,
  strict?: boolean,
): Promise<PublicationRunsPage> {
  const head = publicationHeadPage(tail);
  if (head !== null) return head;
  if (tail.status !== 'ok') throw new Error('Publication journal tail was refused');
  const runs = new Map<string, PublicationRun>();
  const progress = await foldPublicationTail({ tail, strict, runs });
  if (progress.status !== 'ok') return progress;
  return PublicationRunsPageSchema.parse({ ...progress, runs: [...runs.values()] });
}

type FoldProgress = Omit<Extract<PublicationRunsPage, { status: 'ok' }>, 'runs'>;
type PublicationRefusedPage = Exclude<PublicationRunsPage, { status: 'ok' }>;

async function readConfirmedRecords(
  tail: OpenPublicationTail,
): Promise<
  | Extract<Awaited<ReturnType<typeof readSelectedObservationRecords>>, { status: 'ok' }>
  | PublicationRefusedPage
> {
  const page = await readSelectedObservationRecords(
    tail.layout,
    tail.names,
    tail.limit,
    tail.ownerCursor,
  );
  const refusal = await publicationTailRefusal(tail);
  if (refusal !== null) return { schema: PUBLICATION_RUNS_PAGE_SCHEMA, ...refusal };
  if (page.status !== 'ok') {
    throw new Error(`Publication journal record is unreadable: ${page.cursor}`);
  }
  return page;
}

function publicationRunKey(
  invocationId: string,
  identity: { projectId: string; registry: string; packageName: string },
): string {
  return JSON.stringify([
    invocationId,
    identity.projectId,
    identity.registry,
    identity.packageName,
  ]);
}

async function foldPublicationTail(input: {
  tail: OpenPublicationTail;
  strict?: boolean;
  runs: Map<string, PublicationRun>;
  version?: string;
  projectId?: string;
}): Promise<FoldProgress | PublicationRefusedPage> {
  const { runs } = input;
  let tail = input.tail;
  let page = await readConfirmedRecords(tail);
  if (publicationJournalChanged(page)) {
    const reopened = await openPublicationTail(tail);
    if (reopened.status !== 'ok')
      return { schema: PUBLICATION_RUNS_PAGE_SCHEMA, ...reopened };
    tail = reopened;
    page = await readConfirmedRecords(tail);
  }
  if (page.status !== 'ok') return page;
  for (const record of page.records) {
    /*
     * The journal wraps every event with its own sequence and cursor, so the
     * strict event schema cannot be pointed at a stored record: what is
     * validated here is the part the event owns. A deployment record in the
     * same journal simply is not a publication and is skipped, which is how one
     * lane carries both.
     */
    if (record.eventType !== 'release.publication/v1') {
      if (input.strict && record.eventType.startsWith('release.publication/'))
        throw new Error(
          `Publication journal event schema is unsupported: ${record.cursor}`,
        );
      continue;
    }
    const identity = ReleasePublicationIdentitySchema.safeParse(record.observation);
    const payload = ReleasePublicationEventPayloadSchema.safeParse(record.payload);
    if (!identity.success || !payload.success) {
      if (input.strict)
        throw new Error(`Publication journal event is invalid: ${record.cursor}`);
      continue;
    }
    const value = {
      observation: identity.data,
      invocationId: record.invocationId,
      sha: record.sha,
      occurredAt: record.occurredAt,
      payload: payload.data,
    };
    if (value.payload.releaseContent)
      assertReleaseContentIdentity(value.payload.releaseContent, {
        sha: value.sha,
        version: value.payload.version,
        ...(value.payload.productRelease
          ? { unitId: value.payload.productRelease.release.unit.id }
          : {}),
      });
    if (input.version !== undefined && value.payload.version !== input.version) continue;
    if (input.projectId !== undefined && value.observation.projectId !== input.projectId)
      continue;
    const key = publicationRunKey(value.invocationId, value.observation);
    const existing = runs.get(key);
    const stages = [
      ...(existing?.stages ?? []),
      {
        eventId: record.eventId,
        transitionOrdinal: value.payload.transitionOrdinal,
        ownerCursor: record.cursor,
        stage: value.payload.stage,
        state: value.payload.state,
        occurredAt: value.occurredAt,
        durationMs: value.payload.durationMs,
        ...(value.payload.detail ? { detail: value.payload.detail } : {}),
      },
    ];
    runs.set(
      key,
      PublicationRunSchema.parse({
        identity: value.observation,
        invocationId: value.invocationId,
        sha: value.sha,
        version: value.payload.version,
        releaseContent:
          value.payload.releaseContent ??
          existing?.releaseContent ??
          producerNotDeclared(),
        ...(value.payload.productRelease
          ? { productRelease: value.payload.productRelease }
          : {}),
        tag: value.payload.tag,
        plannedStages: value.payload.plannedStages,
        state: value.payload.state,
        stage: value.payload.stage,
        startedAt: existing?.startedAt ?? value.occurredAt,
        updatedAt: value.occurredAt,
        durationMs: totalDuration(stages),
        ...((value.payload.releaseIntent ?? existing?.releaseIntent)
          ? { releaseIntent: value.payload.releaseIntent ?? existing?.releaseIntent }
          : {}),
        evidence: {
          ...((value.payload.evidence.taskResultBuilds ??
          existing?.evidence.taskResultBuilds)
            ? {
                taskResultBuilds:
                  value.payload.evidence.taskResultBuilds ??
                  existing?.evidence.taskResultBuilds,
              }
            : {}),
          ...((value.payload.evidence.taskResults ?? existing?.evidence.taskResults)
            ? {
                taskResults:
                  value.payload.evidence.taskResults ?? existing?.evidence.taskResults,
              }
            : {}),
          ci: value.payload.evidence.ci ?? existing?.evidence.ci ?? null,
          release: value.payload.evidence.release ?? existing?.evidence.release ?? null,
          coordination:
            value.payload.evidence.coordination ??
            existing?.evidence.coordination ??
            null,
        },
        stages,
      }),
    );
  }
  return {
    status: 'ok',
    schema: PUBLICATION_RUNS_PAGE_SCHEMA,
    nextCursor:
      page.rawLast !== undefined && page.nextCursor
        ? publicationCheckpoint(page.nextCursor, page.rawLast)
        : tail.cursor,
    recordsRead: page.records.length,
    complete: page.complete,
  };
}

/**
 * How many journal records one whole-ledger search may read before it stops.
 *
 * A search exists to answer "is this in the ledger", and an unbounded walk over
 * somebody's disk is not an answer a command may take. The bound is reported
 * rather than hidden, because a bounded search that says "not found" has
 * answered a different question than the one asked.
 */
const MAX_PUBLICATION_SEARCH_RECORDS = 20_000;

/**
 * Find runs anywhere in the ledger, rather than in whichever page came back.
 *
 * The question "is version X in the journal" was being answered by a person
 * looking at one page, and a page cannot answer it: the record bound is not a
 * run bound, so the first page of a ledger with thousands of records shows a
 * handful of the oldest runs. Answered that way once, out loud, to another
 * project — the version was there and the letter said it was not.
 */
export async function findPublicationRuns(input: {
  root: string;
  version?: string;
  projectId?: string;
  maxRecords?: number;
  strict?: boolean;
}): Promise<PublicationRunSearch> {
  const budget = input.maxRecords ?? MAX_PUBLICATION_SEARCH_RECORDS;
  const found = new Map<string, PublicationRun>();
  let cursor: string | null = null;
  let recordsRead = 0;
  let complete = false;
  while (recordsRead < budget) {
    const tail = await openPublicationTail({
      root: input.root,
      cursor,
      limit: Math.min(500, budget - recordsRead),
    });
    if (tail.status !== 'ok') throw searchCursorRefusal(tail);
    const page = await foldPublicationTail({ ...input, tail, runs: found });
    if (page.status !== 'ok') throw searchCursorRefusal(page);
    recordsRead += page.recordsRead;
    cursor = page.nextCursor;
    if (page.complete) {
      complete = true;
      break;
    }
    if (page.recordsRead === 0) {
      complete = true;
      break;
    }
  }
  return PublicationRunSearchSchema.parse({
    status: 'ok',
    schema: 'publication-run-search/v2',
    runs: [...found.values()],
    recordsRead,
    complete,
    nextCursor: complete ? null : cursor,
  });
}

function searchCursorRefusal(
  page: Exclude<PublicationRunsPage | PublicationTail, { status: 'ok' }>,
): Error {
  const reason = page.status === 'cursor-reset' ? page.reason : page.status;
  return new Error(
    `Publication journal changed during the search (${reason}); the oldest available is ${page.firstAvailableCursor ?? 'none'}`,
  );
}
