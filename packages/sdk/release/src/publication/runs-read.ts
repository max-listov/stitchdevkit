import { z } from 'zod';
import type { ReleaseTimingBreakdown } from '../../../src/release-observability.ts';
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
 * Fold raw stage transitions into the latest measured duration per stage, ignoring `superseded`
 * closures (which close a run without measuring a stage duration).
 */
export function measuredPublicationStageDurations(
  stages: ReadonlyArray<{
    stage: string;
    state: 'running' | 'verified' | 'failed' | 'superseded';
    durationMs: number | null;
  }>,
): Map<string, number> {
  const measured = new Map<string, number>();
  for (const entry of stages) {
    if (entry.state === 'superseded' || entry.durationMs === null) continue;
    measured.set(entry.stage, entry.durationMs);
  }
  return measured;
}

/**
 * The sum of what was measured, or nothing.
 *
 * A partial sum presented as the run's duration is the shape this codebase refuses elsewhere: it
 * looks like an answer and is one only when every stage in the completed prefix was measured.
 * Requiring completeness against `plannedStages` also prevents a pagination boundary that splits
 * a run across pages from returning a partial sum for the trailing slice.
 */
function totalDuration(
  stages: ReadonlyArray<{
    stage: string;
    state: 'running' | 'verified' | 'failed' | 'superseded';
    durationMs: number | null;
  }>,
  plannedStages: readonly string[],
  runState: 'running' | 'verified' | 'failed' | 'superseded',
  currentStage: string,
): number | null {
  if (runState === 'running' || runState === 'superseded') return null;
  const required =
    runState === 'verified'
      ? plannedStages
      : (() => {
          const index = plannedStages.indexOf(currentStage);
          return index >= 0 ? plannedStages.slice(0, index + 1) : [];
        })();
  if (required.length === 0) return null;
  const measured = measuredPublicationStageDurations(stages);
  let total = 0;
  for (const stage of required) {
    const duration = measured.get(stage);
    if (duration === undefined) return null;
    total += duration;
  }
  return total;
}

const GATE_STAGE_NAMES = new Set([
  'gates',
  'gate',
  'ci',
  'evidence',
  'certify',
  'verify',
  'attest',
]);
const BUILD_STAGE_NAMES = new Set(['assemble', 'build', 'package']);
const PUBLISH_STAGE_NAMES = new Set([
  'npm',
  'publish',
  'github-release',
  'publish-release',
  'push',
]);

function publicationTimingBreakdown(
  stages: ReadonlyArray<{
    stage: string;
    state: 'running' | 'verified' | 'failed' | 'superseded';
    durationMs: number | null;
  }>,
  durationMs: number | null,
): ReleaseTimingBreakdown | undefined {
  const measured = measuredPublicationStageDurations(stages);
  if (measured.size === 0) return undefined;
  let gateMs: number | null = null;
  let buildMs: number | null = null;
  let publishMs: number | null = null;
  for (const [stage, ms] of measured) {
    if (
      GATE_STAGE_NAMES.has(stage) ||
      stage.endsWith('-gates') ||
      stage.startsWith('gate-')
    ) {
      gateMs = (gateMs ?? 0) + ms;
    } else if (BUILD_STAGE_NAMES.has(stage)) {
      buildMs = (buildMs ?? 0) + ms;
    } else if (PUBLISH_STAGE_NAMES.has(stage)) {
      publishMs = (publishMs ?? 0) + ms;
    }
  }
  return {
    scope: 'full-pipeline',
    deployMs: null,
    gateMs,
    buildMs,
    publishMs,
    totalMs: durationMs,
  };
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
  /** Maximum serialized UTF-8 JSON page size in bytes. */
  maxBytes?: number;
  /** Authority decisions refuse malformed publication records instead of omitting them. */
  strict?: boolean;
}): Promise<PublicationRunsPage> {
  return readPublicationRunsFromTail(await openPublicationTail(input), {
    strict: input.strict,
    maxBytes: input.maxBytes,
  });
}

/** Share the view already inspected by the CLI's early poll. */
export async function readPublicationRunsFromTail(
  tail: PublicationTail,
  options?: boolean | { strict?: boolean; maxBytes?: number },
): Promise<PublicationRunsPage> {
  const strict = typeof options === 'boolean' ? options : options?.strict;
  const maxBytes =
    typeof options === 'object' && options?.maxBytes !== undefined
      ? z.number().int().positive().parse(options.maxBytes)
      : undefined;
  const head = publicationHeadPage(tail);
  if (head !== null) {
    if (head.status === 'ok' && maxBytes !== undefined) {
      const observedBytes = Buffer.byteLength(JSON.stringify(head), 'utf8');
      if (observedBytes > maxBytes) {
        return PublicationRunsPageSchema.parse({
          status: 'oversized',
          schema: PUBLICATION_RUNS_PAGE_SCHEMA,
          maxBytes,
          observedBytes,
          cursor: tail.status === 'ok' ? tail.ownerCursor : null,
        });
      }
    }
    return head;
  }
  if (tail.status !== 'ok') throw new Error('Publication journal tail was refused');
  const runs = new Map<string, PublicationRun>();
  const progress = await foldPublicationTail({ tail, strict, maxBytes, runs });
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

function exactPublicationPageBytes(input: {
  nextCursor: string | null;
  recordsRead: number;
  complete: boolean;
  runsCount: number;
  runsBytesSum: number;
}): number {
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({
      status: 'ok',
      schema: PUBLICATION_RUNS_PAGE_SCHEMA,
      runs: [],
      nextCursor: input.nextCursor,
      recordsRead: input.recordsRead,
      complete: input.complete,
    }),
    'utf8',
  );
  const commas = input.runsCount > 1 ? input.runsCount - 1 : 0;
  return envelopeBytes + input.runsBytesSum + commas;
}

async function foldPublicationTail(input: {
  tail: OpenPublicationTail;
  strict?: boolean;
  maxBytes?: number;
  runs: Map<string, PublicationRun>;
  version?: string;
  projectId?: string;
}): Promise<FoldProgress | PublicationRefusedPage> {
  const { runs, maxBytes } = input;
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
  if (page.records.length === 0 && maxBytes !== undefined) {
    const emptyBytes = exactPublicationPageBytes({
      nextCursor: tail.cursor,
      recordsRead: 0,
      complete: page.complete,
      runsCount: runs.size,
      runsBytesSum: 0,
    });
    if (emptyBytes > maxBytes) {
      return {
        status: 'oversized',
        schema: PUBLICATION_RUNS_PAGE_SCHEMA,
        maxBytes,
        observedBytes: emptyBytes,
        cursor: tail.ownerCursor,
      };
    }
  }
  const perRunBytes = new Map<string, number>();
  let runsBytesSum = 0;
  let committedNextCursor = tail.cursor;
  let committedRecordsRead = 0;
  let committedComplete = page.complete;
  for (let index = 0; index < page.records.length; index++) {
    const record = page.records[index];
    if (!record) continue;
    const rawRecord = page.rawRecords[index];
    const candidateNextCursor =
      rawRecord !== undefined
        ? publicationCheckpoint(record.cursor, rawRecord)
        : record.cursor;
    const candidateRecordsRead = index + 1;
    const candidateComplete = page.complete && index === page.records.length - 1;
    let runUpdate: { key: string; nextRun: PublicationRun } | null = null;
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
    } else {
      const identity = ReleasePublicationIdentitySchema.safeParse(record.observation);
      const payload = ReleasePublicationEventPayloadSchema.safeParse(record.payload);
      if (!identity.success || !payload.success) {
        if (input.strict)
          throw new Error(`Publication journal event is invalid: ${record.cursor}`);
      } else {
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
        const matchesFilter =
          (input.version === undefined || value.payload.version === input.version) &&
          (input.projectId === undefined ||
            value.observation.projectId === input.projectId);
        if (matchesFilter) {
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
          const durationMs = totalDuration(
            stages,
            value.payload.plannedStages,
            value.payload.state,
            value.payload.stage,
          );
          const timing = publicationTimingBreakdown(stages, durationMs);
          const actor = value.payload.actor ?? existing?.actor;
          const attemptNumber = value.payload.attemptNumber ?? existing?.attemptNumber;
          runUpdate = {
            key,
            nextRun: PublicationRunSchema.parse({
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
              durationMs,
              ...(timing ? { timing } : {}),
              ...(actor ? { actor } : {}),
              ...(attemptNumber !== undefined ? { attemptNumber } : {}),
              ...((value.payload.releaseIntent ?? existing?.releaseIntent)
                ? {
                    releaseIntent: value.payload.releaseIntent ?? existing?.releaseIntent,
                  }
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
                        value.payload.evidence.taskResults ??
                        existing?.evidence.taskResults,
                    }
                  : {}),
                ci: value.payload.evidence.ci ?? existing?.evidence.ci ?? null,
                release:
                  value.payload.evidence.release ?? existing?.evidence.release ?? null,
                coordination:
                  value.payload.evidence.coordination ??
                  existing?.evidence.coordination ??
                  null,
              },
              stages,
            }),
          };
        }
      }
    }
    if (maxBytes !== undefined) {
      const nextRunBytes =
        runUpdate === null
          ? 0
          : Buffer.byteLength(JSON.stringify(runUpdate.nextRun), 'utf8');
      const prevRunBytes =
        runUpdate === null ? undefined : perRunBytes.get(runUpdate.key);
      const candidateRunsCount =
        runUpdate === null || prevRunBytes !== undefined ? runs.size : runs.size + 1;
      const candidateRunsBytesSum =
        runUpdate === null
          ? runsBytesSum
          : runsBytesSum - (prevRunBytes ?? 0) + nextRunBytes;
      const candidateBytes = exactPublicationPageBytes({
        nextCursor: candidateNextCursor,
        recordsRead: candidateRecordsRead,
        complete: candidateComplete,
        runsCount: candidateRunsCount,
        runsBytesSum: candidateRunsBytesSum,
      });
      if (candidateBytes > maxBytes) {
        if (index === 0) {
          return {
            status: 'oversized',
            schema: PUBLICATION_RUNS_PAGE_SCHEMA,
            maxBytes,
            observedBytes: candidateBytes,
            cursor: record.cursor,
          };
        }
        return {
          status: 'ok',
          schema: PUBLICATION_RUNS_PAGE_SCHEMA,
          nextCursor: committedNextCursor,
          recordsRead: committedRecordsRead,
          complete: false,
        };
      }
      if (runUpdate !== null) {
        runs.set(runUpdate.key, runUpdate.nextRun);
        perRunBytes.set(runUpdate.key, nextRunBytes);
        runsBytesSum = candidateRunsBytesSum;
      }
    } else if (runUpdate !== null) {
      runs.set(runUpdate.key, runUpdate.nextRun);
    }
    committedNextCursor = candidateNextCursor;
    committedRecordsRead = candidateRecordsRead;
    committedComplete = candidateComplete;
  }
  return {
    status: 'ok',
    schema: PUBLICATION_RUNS_PAGE_SCHEMA,
    nextCursor:
      committedRecordsRead > 0
        ? committedNextCursor
        : page.rawLast !== undefined && page.nextCursor
          ? publicationCheckpoint(page.nextCursor, page.rawLast)
          : tail.cursor,
    recordsRead: committedRecordsRead,
    complete: committedComplete,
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
  if (page.status === 'oversized') {
    return new Error(
      `Publication journal page exceeded maxBytes (${page.observedBytes} > ${page.maxBytes}) at ${page.cursor ?? 'head'}`,
    );
  }
  const reason = page.status === 'cursor-reset' ? page.reason : page.status;
  return new Error(
    `Publication journal changed during the search (${reason}); the oldest available is ${page.firstAvailableCursor ?? 'none'}`,
  );
}
