import { canonicalJson } from '../../../../src/index.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import { readNodeReleaseSourceArtifact } from '../release/source-artifacts.ts';
import {
  observationJournalRegression,
  observationJournalResealCommand,
} from './journal-regression.ts';
import {
  MAX_NODE_RELEASE_OBSERVATION_PAGE_BYTES,
  type NodeReleaseObservationEvent,
  NodeReleaseObservationEventSchema,
  type NodeReleaseObservationReadInputSchema,
} from './release-contract.ts';
import { identityKey } from './release-identity.ts';
import type { IndexState } from './release-state-schema.ts';
import {
  observationRetirementCommand,
  observationRetirementResolution,
} from './retirement-resolution.ts';

type Request = ReturnType<typeof NodeReleaseObservationReadInputSchema.parse>;
type IndexRecord = IndexState['records'][number];
type ControlRecord = Extract<IndexRecord, { kind: 'control' }>;
type EventRecord = Extract<IndexRecord, { kind: 'event' }>;

/**
 * A page as the reader builds it. The schema judges it before it leaves: a control record
 * carries the wider reasons of the index, and the page narrows them where it is parsed.
 */
export type ObservationPageDraft = { schema: string; status: string } & Record<
  string,
  unknown
>;

export interface ObservationPageScope {
  members: readonly ReleaseObservationIdentity[];
  maxPageBytes: number;
}

function observationPageBytes(
  recordBytes: number,
  recordCount: number,
  nextCursor: string | null,
): number {
  let byteLength = 0;
  for (let iteration = 0; iteration < 3; iteration += 1) {
    byteLength =
      Buffer.byteLength(
        canonicalJson({
          schema: 'node-release-observation-page/v1',
          status: 'ok',
          records: [],
          byteLength,
          nextCursor,
        }),
      ) +
      recordBytes +
      Math.max(0, recordCount - 1);
  }
  return byteLength;
}

function cursorOf(record: IndexRecord): string {
  return record.kind === 'event' ? record.event.cursor : record.cursor;
}

/** Where a page after `request.after` starts, or the page that says it cannot. */
function startOfPage(
  state: IndexState,
  after: string | null | undefined,
): { start: number } | { page: ObservationPageDraft } {
  if (!after) return { start: 0 };
  if (state.expiredCursors.includes(after)) {
    const first = state.records.at(0);
    return {
      page: {
        schema: 'node-release-observation-page/v1',
        status: 'expired-cursor',
        firstAvailableCursor:
          first?.kind === 'event' ? first.event.cursor : (first?.cursor ?? null),
      },
    };
  }
  const found = state.records.findIndex((record) => cursorOf(record) === after);
  if (found < 0)
    return {
      page: {
        schema: 'node-release-observation-page/v1',
        status: 'unavailable',
        cursor: null,
        identity: null,
        reason: 'index-unavailable',
      },
    };
  return { start: found + 1 };
}

/** The page a control record becomes: a gap, a corrupt record, an unavailable source or its resolution. */
async function controlPage(
  catalogFile: string,
  state: IndexState,
  record: ControlRecord,
): Promise<ObservationPageDraft> {
  const cursor = record.cursor;
  const resolution = await observationRetirementResolution({
    catalogFile,
    state,
    record,
  });
  if (resolution)
    return {
      schema: 'node-release-observation-page/v1',
      status: 'resolved-control',
      originalStatus: 'unavailable',
      reason: record.reason,
      identity: record.identity,
      cursor,
      nextCursor: cursor,
      resolution,
    };
  if (record.status === 'gap')
    return {
      schema: 'node-release-observation-page/v1',
      status: 'gap',
      cursor,
      identity: ReleaseObservationIdentitySchema.parse(record.identity),
      reason:
        record.reason === 'source-record-missing'
          ? record.reason
          : 'source-cursor-expired',
      firstAvailableOwnerCursor: record.firstAvailableOwnerCursor,
    };
  if (record.status === 'corrupt-record')
    return {
      schema: 'node-release-observation-page/v1',
      status: 'corrupt-record',
      cursor,
      identity: record.identity,
      reason: record.reason,
      ...(record.collision ? { collision: record.collision } : {}),
    };
  const retireCommand = await observationRetirementCommand({
    catalogFile,
    state,
    record,
  });
  const repairCommand = retireCommand ? null : await journalRepairCommand(state, record);
  return {
    schema: 'node-release-observation-page/v1',
    status: 'unavailable',
    cursor,
    identity: record.identity,
    reason: record.reason,
    ...(retireCommand ? { retireCommand } : {}),
    ...(repairCommand ? { repairCommand } : {}),
  };
}

/**
 * For a source the node still follows whose journal went back behind what the node read of it:
 * the owner's command that seals the loss and follows the new journal, so the source releases on
 * without being retired. Null for every other refusal.
 */
async function journalRepairCommand(
  state: IndexState,
  record: ControlRecord,
): Promise<string | null> {
  if (record.reason !== 'source-unavailable' || !record.identity) return null;
  const checkpoint = state.checkpoints[identityKey(record.identity)];
  if (!checkpoint || !(checkpoint.active || checkpoint.accepted)) return null;
  return (await observationJournalRegression(checkpoint))
    ? observationJournalResealCommand(
        ReleaseObservationIdentitySchema.parse(record.identity),
      )
    : null;
}

/** The event as the request wants it: with the evidence of its source, when asked for. */
async function eventForPage(
  stateRoot: string,
  record: EventRecord,
  includeSourceEvidence: boolean | undefined,
): Promise<NodeReleaseObservationEvent | 'source-evidence-invalid'> {
  if (!includeSourceEvidence) return record.event;
  try {
    return NodeReleaseObservationEventSchema.parse({
      ...record.event,
      sourceEvidence: (await readNodeReleaseSourceArtifact(
        stateRoot,
        record.dedupeKey,
      )) ?? {
        status: 'unproven',
        reason: 'source-evidence-unavailable',
      },
    });
  } catch {
    return 'source-evidence-invalid';
  }
}

/**
 * One page of the node's observation index after a cursor.
 *
 * A record belonging to a source outside the scope is skipped, and the cursor moves
 * past it. A control record ends the page unless events were already selected, in
 * which case it opens the next one.
 */
export async function readObservationPage(input: {
  stateRoot: string;
  catalogFile: string;
  scope?: ObservationPageScope;
  state: IndexState;
  request: Request;
}): Promise<ObservationPageDraft> {
  const { stateRoot, catalogFile, scope, state, request } = input;
  const members = scope ? new Set(scope.members.map(canonicalJson)) : null;
  const started = startOfPage(state, request.after);
  if ('page' in started) return started.page;
  const selected: NodeReleaseObservationEvent[] = [];
  let recordBytes = 0;
  const pageLimit = Math.min(
    scope?.maxPageBytes ?? MAX_NODE_RELEASE_OBSERVATION_PAGE_BYTES,
    MAX_NODE_RELEASE_OBSERVATION_PAGE_BYTES,
  );
  let nextCursor = request.after;
  for (const record of state.records.slice(started.start)) {
    const cursor = cursorOf(record);
    const identity = record.kind === 'event' ? record.event.identity : record.identity;
    if (members && identity && !members.has(canonicalJson(identity))) {
      nextCursor = cursor;
      continue;
    }
    if (record.kind === 'control') {
      if (record.resolution) {
        nextCursor = cursor;
        continue;
      }
      if (selected.length > 0) break;
      return controlPage(catalogFile, state, record);
    }
    // Encode each immutable record once; repeatedly encoding the growing
    // candidate page makes a retained journal quadratic in page size.
    const event = await eventForPage(stateRoot, record, request.includeSourceEvidence);
    if (event === 'source-evidence-invalid')
      return {
        schema: 'node-release-observation-page/v1',
        status: 'corrupt-record',
        cursor,
        identity: record.event.identity,
        reason: 'source-evidence-invalid',
      };
    const entryBytes = Buffer.byteLength(canonicalJson(event));
    if (observationPageBytes(entryBytes, 1, record.event.cursor) > pageLimit)
      return {
        schema: 'node-release-observation-page/v1',
        status: 'corrupt-record',
        cursor,
        identity: record.event.identity,
        reason: 'record-oversized',
      };
    if (selected.length >= request.limit) break;
    if (
      observationPageBytes(
        recordBytes + entryBytes,
        selected.length + 1,
        record.event.cursor,
      ) > pageLimit
    )
      break;
    selected.push(NodeReleaseObservationEventSchema.parse(event));
    recordBytes += entryBytes;
    nextCursor = cursor;
  }
  return {
    schema: 'node-release-observation-page/v1',
    status: 'ok',
    records: selected,
    byteLength: observationPageBytes(recordBytes, selected.length, nextCursor),
    nextCursor,
  };
}
