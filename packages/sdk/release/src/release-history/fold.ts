import path from 'node:path';
import { z } from 'zod';
import { ActorSchema, knownActor } from '../../../src/actor.ts';
import {
  type ReleaseMigrationsAudit,
  ReleaseMigrationsAuditSchema,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { codedMessage } from '../cli/coded-message.ts';
import type { ObservationJournalRecord } from '../node/observation/observation-event-input.ts';
import { ReleaseLiveLogReferenceSchema } from '../node/read/read-cursors.ts';
import { summarizePublicationTiming } from '../publication/stage-timing.ts';
import {
  NodeReleaseAvailabilitySchema,
  type NodeReleaseOutcome,
  NodeReleaseOutcomeSchema,
  type NodeReleaseRecord,
  NodeReleaseRecoverySchema,
  type NodeReleaseStage,
} from './contract.ts';
import {
  deriveReleaseLinks,
  normalizeConfirmedReleaseUrl,
  normalizeRepositorySlug,
  withDerivedReleaseLinks,
} from './release-links.ts';

/*
 * What a release is remembered by, read field by field. An event is read by several generations of DevKit,
 * and one field this version cannot read must not cost the release its place in the history, so each is
 * `null` on its own instead of refusing the event.
 */
const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullable().catch(null).default(null);

const NotesSchema = z.object({ status: z.literal('declared'), text: z.string().min(1) });
const ContentSchema = z.object({
  repositoryId: optional(z.string().min(1).max(256)),
  units: z.array(
    z.object({
      unit: z.object({ id: z.string().min(1) }),
      version: z.string().min(1),
      summary: optional(z.string().min(1)),
      notes: optional(NotesSchema),
    }),
  ),
});
const EvidenceSchema = z.object({
  release: optional(z.string().min(1)),
  coordination: optional(
    z.object({
      registry: optional(
        z.object({
          state: optional(z.string().min(1)),
          url: optional(z.string().min(1)),
        }),
      ),
    }),
  ),
});
const DeclarationSchema = z.object({
  purpose: optional(z.object({ text: z.string().min(1) })),
  workItems: optional(
    z.object({
      items: z.array(
        z.object({
          repositoryId: z.string().min(1),
          workItemId: z.string().min(1),
          locator: optional(z.string().min(1)),
        }),
      ),
    }),
  ),
});
const StageTimingSchema = z.object({
  id: z.string().min(1),
  durationMs: z.int().min(0),
});

const PayloadSchema = z.object({
  state: optional(NodeReleaseOutcomeSchema),
  /* A deployment names the stage of its production or of its operator, a publication its own. */
  stage: optional(z.string().min(1)),
  productionStage: optional(z.string().min(1)),
  operatorStage: optional(z.string().min(1)),
  version: optional(z.string().min(1)),
  tag: optional(z.string().min(1)),
  previousSha: optional(GitShaSchema),
  command: optional(z.enum(['deploy', 'rollback'])),
  attemptNumber: optional(z.int().min(1)),
  durationMs: optional(z.int().min(0)),
  detail: optional(z.string().min(1)),
  actor: optional(ActorSchema),
  stages: optional(z.array(StageTimingSchema)),
  productRelease: optional(
    z.object({ release: z.object({ version: z.string().min(1) }) }),
  ),
  releaseContent: optional(ContentSchema),
  /* Declared by a publication as it is, bound to its delivery by a deployment. */
  releaseIntent: optional(
    z.union([
      z.object({ declaration: DeclarationSchema }).transform((it) => it.declaration),
      DeclarationSchema,
    ]),
  ),
  operatorOutcome: optional(
    z.object({ failure: z.object({ code: z.string(), message: z.string() }) }),
  ),
  abandonment: optional(z.object({ lastTrustworthyAt: z.string() })),
  recovery: optional(NodeReleaseRecoverySchema.shape.state),
  recoveryReasons: optional(z.array(z.string().min(1))),
  availability: optional(NodeReleaseAvailabilitySchema),
  migrations: optional(ReleaseMigrationsAuditSchema),
  timing: optional(ReleaseTimingBreakdownSchema),
  plannedStages: optional(z.array(z.string().min(1))),
  liveLogReference: optional(ReleaseLiveLogReferenceSchema),
  cwd: optional(z.string().min(1).max(4096)),
  publishedAt: optional(UtcInstantSchema),
  pausedBefore: optional(z.string().min(1)),
  repository: optional(z.string().min(1).max(256)),
  evidence: optional(EvidenceSchema),
});
type Payload = z.infer<typeof PayloadSchema>;

/** The attempt a failed deployment left beside its journal: why, how long each stage took and the interruption. */
export const RecordedAttemptSchema = z.object({
  failureDetail: optional(z.string().min(1)),
  stages: optional(z.array(StageTimingSchema)),
  availability: optional(NodeReleaseAvailabilitySchema),
});
export type RecordedAttempt = z.infer<typeof RecordedAttemptSchema>;

const UNFINISHED: ReadonlySet<NodeReleaseOutcome> = new Set([
  'running',
  'not-launched',
  'unknown',
]);
const SUCCESSFUL: ReadonlySet<NodeReleaseOutcome> = new Set([
  'verified',
  'rehearsed',
  'no-op',
]);

/** Whether the release has said its last word. */
export const isEndedRelease = (outcome: NodeReleaseOutcome): boolean =>
  !UNFINISHED.has(outcome);

/** The outcomes whose reason is asked for. */
export const isFailedRelease = (outcome: NodeReleaseOutcome): boolean =>
  !UNFINISHED.has(outcome) && !SUCCESSFUL.has(outcome);

function outcomeOf(
  record: ObservationJournalRecord,
  payload: Payload,
  previous: NodeReleaseRecord | null,
): NodeReleaseOutcome {
  if (record.eventType.startsWith('release.verified/')) return 'verified';
  return payload.state ?? previous?.outcome ?? 'running';
}

function stageStateOf(
  outcome: NodeReleaseOutcome,
  measured: boolean,
): NodeReleaseStage['state'] {
  if (isFailedRelease(outcome)) return 'failed';
  return UNFINISHED.has(outcome) && !measured ? 'running' : 'passed';
}

/** The stages with the word of this event: a stage the release went past is no longer running. */
function stagesOf(
  previous: readonly NodeReleaseStage[],
  name: string | null,
  outcome: NodeReleaseOutcome,
  durationMs: number | null,
): NodeReleaseStage[] {
  if (name === null) return [...previous];
  const stage: NodeReleaseStage = {
    name,
    state: stageStateOf(outcome, durationMs !== null),
    durationMs:
      durationMs ?? previous.find((earlier) => earlier.name === name)?.durationMs ?? null,
  };
  const passed = previous.map(
    (earlier): NodeReleaseStage =>
      earlier.state === 'running' ? { ...earlier, state: 'passed' } : earlier,
  );
  return passed.some((earlier) => earlier.name === name)
    ? passed.map((earlier) => (earlier.name === name ? stage : earlier))
    : [...passed, stage];
}

/** The stages an attempt measured, over the ones its events named. */
function measuredStages(
  named: readonly NodeReleaseStage[],
  timings: readonly z.infer<typeof StageTimingSchema>[] | null,
): NodeReleaseStage[] {
  const known = new Map(named.map((stage) => [stage.name, stage]));
  for (const { id, durationMs } of timings ?? [])
    known.set(id, {
      name: id,
      state: known.get(id)?.state === 'failed' ? 'failed' : 'passed',
      durationMs,
    });
  return [...known.values()];
}

function reasonOf(payload: Payload, attempt: RecordedAttempt | null): string | null {
  const failure = payload.operatorOutcome?.failure;
  if (attempt?.failureDetail) return attempt.failureDetail;
  if (failure) return codedMessage(failure);
  if (payload.detail) return payload.detail;
  if (payload.abandonment)
    return `its process was gone; it was last known to be alive at ${payload.abandonment.lastTrustworthyAt}`;
  return payload.recoveryReasons?.length ? payload.recoveryReasons.join(', ') : null;
}

const migrationsOf = (audit: ReleaseMigrationsAudit): NodeReleaseRecord['migrations'] =>
  audit.status === 'applied' || audit.status === 'none'
    ? { status: audit.status, count: audit.count, names: audit.names, reason: null }
    : { status: audit.status, count: null, names: [], reason: audit.reason };

/** Where the time of a publication went, counted from the stages it measured; a deployment says it itself. */
function publicationTimingOf(
  payload: Payload,
  outcome: NodeReleaseOutcome,
  stage: string | null,
  stages: readonly NodeReleaseStage[],
): NodeReleaseRecord['timing'] {
  if (payload.plannedStages === null || stage === null) return null;
  if (outcome !== 'verified' && outcome !== 'failed') return null;
  const { timing } = summarizePublicationTiming({
    stages: stages.map(({ name, durationMs }) => ({
      stage: name,
      state: 'verified',
      durationMs,
    })),
    plannedStages: payload.plannedStages,
    runState: outcome,
    currentStage: stage,
  });
  return timing ?? null;
}

function textsOf(
  payload: Payload,
  previous: NodeReleaseRecord | null,
): Pick<NodeReleaseRecord, 'purpose' | 'contents' | 'workItems'> {
  const contents = payload.releaseContent?.units.map(
    ({ unit, version, summary, notes }) => ({
      unit: unit.id,
      version,
      summary,
      notes: notes?.text ?? null,
    }),
  );
  const { purpose, workItems } = payload.releaseIntent ?? {};
  return {
    purpose: purpose?.text ?? previous?.purpose ?? null,
    contents: contents ?? previous?.contents ?? [],
    workItems:
      workItems?.items.map(({ repositoryId, workItemId, locator }) => ({
        repositoryId,
        workItemId,
        ...(locator === null ? {} : { file: path.posix.basename(locator) }),
      })) ??
      previous?.workItems ??
      [],
  };
}

function releaseUrlFromEvidence(evidence: Payload['evidence']): string | null {
  if (evidence === null) return null;
  if (evidence.coordination !== null) {
    const registry = evidence.coordination.registry;
    return registry?.state === 'published'
      ? normalizeConfirmedReleaseUrl(registry.url)
      : null;
  }
  return normalizeConfirmedReleaseUrl(evidence.release);
}

/** The commits of a release, when somebody looked for them. */
const commitsOf = (
  release: NodeReleaseRecord | null,
): Pick<NodeReleaseRecord, 'commitCount' | 'commits'> => ({
  ...(release?.commitCount === undefined ? {} : { commitCount: release.commitCount }),
  ...(release?.commits === undefined ? {} : { commits: release.commits }),
});

/** Additional verified context resolved alongside a journal event (for example from a checkout passport). */
export interface FoldReleaseContext {
  readonly repository?: string | null;
}

/**
 * A release this machine recorded, with what it did not say itself taken from a record handed over: a journal
 * may have lost its first events, or never have told why. What it did say stands.
 */
export function fillInRelease(
  own: NodeReleaseRecord,
  handed: NodeReleaseRecord,
): NodeReleaseRecord {
  const either = <T>(said: readonly T[], told: readonly T[]): T[] => [
    ...(said.length > 0 ? said : told),
  ];
  return withDerivedReleaseLinks({
    ...own,
    version: own.version ?? handed.version,
    tag: own.tag ?? handed.tag,
    previousSha: own.previousSha ?? handed.previousSha,
    command: own.command ?? handed.command,
    attemptNumber: own.attemptNumber ?? handed.attemptNumber,
    stage: own.stage ?? handed.stage,
    reason: own.reason ?? (isFailedRelease(own.outcome) ? handed.reason : null),
    actor: knownActor(handed.actor ?? undefined, own.actor ?? undefined) ?? null,
    stages: either(own.stages, handed.stages),
    availability: own.availability ?? handed.availability,
    timing: own.timing ?? handed.timing,
    migrations: own.migrations ?? handed.migrations,
    recovery: own.recovery ?? handed.recovery,
    commitSubject: own.commitSubject ?? handed.commitSubject,
    ...commitsOf(own.commitCount === undefined ? handed : own),
    ...(own.cwd !== undefined || handed.cwd !== undefined
      ? { cwd: own.cwd ?? handed.cwd ?? null }
      : {}),
    ...(own.publishedAt !== undefined || handed.publishedAt !== undefined
      ? { publishedAt: own.publishedAt ?? handed.publishedAt ?? null }
      : {}),
    ...(own.repository !== undefined || handed.repository !== undefined
      ? { repository: own.repository ?? handed.repository ?? null }
      : {}),
    ...(own.releaseUrl !== undefined || handed.releaseUrl !== undefined
      ? { releaseUrl: own.releaseUrl ?? handed.releaseUrl ?? null }
      : {}),
    purpose: own.purpose ?? handed.purpose,
    contents: either(own.contents, handed.contents),
    workItems: either(own.workItems, handed.workItems),
  });
}

const RELEASE_EVENT = /^release\.(?:lifecycle|verified|publication)\/v[1-9][0-9]*$/u;

/** Whether an event of a journal is about a release; an application says other things in it too. */
export const isReleaseEvent = (record: ObservationJournalRecord): boolean =>
  RELEASE_EVENT.test(record.eventType);

/**
 * The release after one more event of its journal. The last word wins, a field an event leaves out keeps
 * what an earlier one said, and events read twice give the same release.
 */
export function foldReleaseEvent(
  previous: NodeReleaseRecord | null,
  record: ObservationJournalRecord,
  attempt: RecordedAttempt | null = null,
  context: FoldReleaseContext = {},
): NodeReleaseRecord {
  if (
    previous !== null &&
    !UNFINISHED.has(previous.outcome) &&
    Date.parse(record.occurredAt) < Date.parse(previous.updatedAt)
  ) {
    /* Replaying an older event of an already-finished release fills in missing metadata without regressing state. */
    const earlier = foldReleaseEvent(null, record, attempt, context);
    return fillInRelease(previous, earlier);
  }
  const payload = PayloadSchema.parse(record.payload);
  const outcome = outcomeOf(record, payload, previous);
  const at = record.occurredAt;
  const startedAt =
    previous !== null && Date.parse(previous.startedAt) <= Date.parse(at)
      ? previous.startedAt
      : at;
  const finishedAt = UNFINISHED.has(outcome)
    ? null
    : previous?.outcome === outcome && previous.finishedAt !== null
      ? previous.finishedAt
      : at;
  const stage =
    payload.stage ??
    payload.productionStage ??
    payload.operatorStage ??
    previous?.stage ??
    null;
  const texts = textsOf(payload, previous);
  const actor = knownActor(previous?.actor ?? undefined, payload.actor ?? undefined);
  const kind = 'registry' in record.observation ? 'publication' : 'deployment';
  const tag = payload.tag ?? previous?.tag ?? null;
  const links = deriveReleaseLinks({
    kind,
    identity: record.observation,
    outcome,
    tag,
    repository:
      normalizeRepositorySlug(payload.repository) ??
      normalizeRepositorySlug(payload.releaseContent?.repositoryId) ??
      normalizeRepositorySlug(context.repository) ??
      normalizeRepositorySlug(previous?.repository),
    releaseUrl:
      releaseUrlFromEvidence(payload.evidence) ??
      normalizeConfirmedReleaseUrl(previous?.releaseUrl),
  });
  const stages = measuredStages(
    stagesOf(
      previous?.stages ?? [],
      payload.stages === null ? stage : null,
      outcome,
      payload.durationMs,
    ),
    payload.stages ?? attempt?.stages ?? null,
  );
  return {
    id: record.invocationId,
    kind,
    identity: record.observation,
    version:
      payload.version ??
      payload.productRelease?.release.version ??
      texts.contents[0]?.version ??
      previous?.version ??
      null,
    tag,
    sha: record.sha,
    previousSha: payload.previousSha ?? previous?.previousSha ?? null,
    command: payload.command ?? previous?.command ?? null,
    attemptNumber: payload.attemptNumber ?? previous?.attemptNumber ?? null,
    outcome,
    stage,
    reason: isFailedRelease(outcome)
      ? (reasonOf(payload, attempt) ?? previous?.reason ?? null)
      : null,
    actor: actor ?? null,
    startedAt,
    updatedAt: at,
    finishedAt,
    durationMs:
      finishedAt === null
        ? null
        : Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    stages,
    availability:
      payload.availability ?? attempt?.availability ?? previous?.availability ?? null,
    timing:
      (kind === 'publication'
        ? publicationTimingOf(payload, outcome, stage, stages)
        : payload.timing) ??
      previous?.timing ??
      null,
    migrations:
      payload.migrations === null
        ? (previous?.migrations ?? null)
        : migrationsOf(payload.migrations),
    recovery:
      payload.recovery === null
        ? (previous?.recovery ?? null)
        : { state: payload.recovery, reasons: payload.recoveryReasons ?? [] },
    commitSubject: previous?.commitSubject ?? null,
    ...commitsOf(previous),
    cwd: payload.cwd ?? previous?.cwd ?? null,
    publishedAt: payload.publishedAt ?? previous?.publishedAt ?? null,
    pausedBefore: payload.pausedBefore,
    liveLog: UNFINISHED.has(outcome)
      ? (payload.liveLogReference ?? previous?.liveLog ?? null)
      : null,
    repository: links.repository,
    releaseUrl: links.releaseUrl,
    ...texts,
  };
}
