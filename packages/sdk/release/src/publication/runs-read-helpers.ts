import type { ReleaseTimingBreakdown } from '../../../src/release-observability.ts';
import { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import type { ObservationJournalRecord } from '../node/observation/observation-event-input.ts';
import {
  assertReleaseContentIdentity,
  producerNotDeclared,
} from '../release/content-contract.ts';
import {
  PUBLICATION_RUNS_PAGE_SCHEMA,
  type PublicationRun,
  PublicationRunSchema,
  ReleasePublicationEventPayloadSchema,
} from './observation-contract.ts';

export type PublicationStageTimingEntry = {
  stage: string;
  state: 'running' | 'verified' | 'failed' | 'superseded';
  durationMs: number | null;
};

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

/** Exact UTF-8 serialized byte length of a `publication-runs/v2` `ok` page envelope plus runs. */
export function exactPublicationPageBytes(input: {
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

function mergePublicationReleaseContent(
  existing: PublicationRun['releaseContent'],
  incoming: PublicationRun['releaseContent'],
): NonNullable<PublicationRun['releaseContent']> {
  if (incoming === undefined) return existing ?? producerNotDeclared();
  if (existing?.status === 'declared' && incoming.status !== 'declared') {
    return existing;
  }
  return incoming;
}

function mergePublicationActor(
  existing: PublicationRun['actor'],
  incoming: PublicationRun['actor'],
): PublicationRun['actor'] {
  if (incoming === undefined) return existing;
  if (
    existing !== undefined &&
    existing.kind !== 'unknown' &&
    incoming.kind === 'unknown'
  ) {
    return existing;
  }
  return incoming;
}

/**
 * Fold one observation journal record into its updated `PublicationRun`, or return `null` when
 * the record is not a matching `release.publication/v1` transition.
 */
export function foldPublicationRecord(input: {
  record: ObservationJournalRecord;
  strict?: boolean | undefined;
  version?: string | undefined;
  projectId?: string | undefined;
  runs: ReadonlyMap<string, PublicationRun>;
  summarizeTiming: (input: {
    stages: readonly PublicationStageTimingEntry[];
    plannedStages: readonly string[];
    runState: 'running' | 'verified' | 'failed' | 'superseded';
    currentStage: string;
  }) => { durationMs: number | null; timing: ReleaseTimingBreakdown | undefined };
}): { key: string; nextRun: PublicationRun } | null {
  const { record, runs } = input;
  /*
   * The journal wraps every event with its own sequence and cursor, so the
   * strict event schema cannot be pointed at a stored record: what is
   * validated here is the part the event owns. A deployment record in the
   * same journal simply is not a publication and is skipped, which is how one
   * lane carries both.
   */
  if (record.eventType !== 'release.publication/v1') {
    if (input.strict && record.eventType.startsWith('release.publication/')) {
      throw new Error(
        `Publication journal event schema is unsupported: ${record.cursor}`,
      );
    }
    return null;
  }
  const identity = ReleasePublicationIdentitySchema.safeParse(record.observation);
  const payload = ReleasePublicationEventPayloadSchema.safeParse(record.payload);
  if (!identity.success || !payload.success) {
    if (input.strict) {
      throw new Error(`Publication journal event is invalid: ${record.cursor}`);
    }
    return null;
  }
  const value = {
    observation: identity.data,
    invocationId: record.invocationId,
    sha: record.sha,
    occurredAt: record.occurredAt,
    payload: payload.data,
  };
  if (value.payload.releaseContent) {
    assertReleaseContentIdentity(value.payload.releaseContent, {
      sha: value.sha,
      version: value.payload.version,
      ...(value.payload.productRelease
        ? { unitId: value.payload.productRelease.release.unit.id }
        : {}),
    });
  }
  const matchesFilter =
    (input.version === undefined || value.payload.version === input.version) &&
    (input.projectId === undefined || value.observation.projectId === input.projectId);
  if (!matchesFilter) return null;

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
  const { durationMs, timing } = input.summarizeTiming({
    stages,
    plannedStages: value.payload.plannedStages,
    runState: value.payload.state,
    currentStage: value.payload.stage,
  });
  const actor = mergePublicationActor(existing?.actor, value.payload.actor);
  const attemptNumber = value.payload.attemptNumber ?? existing?.attemptNumber;
  return {
    key,
    nextRun: PublicationRunSchema.parse({
      identity: value.observation,
      invocationId: value.invocationId,
      sha: value.sha,
      version: value.payload.version,
      releaseContent: mergePublicationReleaseContent(
        existing?.releaseContent,
        value.payload.releaseContent,
      ),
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
          value.payload.evidence.coordination ?? existing?.evidence.coordination ?? null,
      },
      stages,
    }),
  };
}
