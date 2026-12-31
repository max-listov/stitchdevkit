import { z } from 'zod';
import { ActorSchema, StrictActorSchema } from '../../../src/actor.ts';
import {
  ReleaseAttemptNumberSchema,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  ReleasePublicationIdentitySchema,
  StrictReleasePublicationIdentitySchema,
} from '../contract/observation.ts';
import { ObservationJournalCursorSchema } from '../node/observation/journal-cursor.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
  StrictReleaseContentSchema,
} from '../release/content-contract.ts';
import { ReleaseIntentDeclarationSchema } from '../release/intent-evidence.ts';
import {
  PublicationCoordinationEvidenceSchema,
  StrictPublicationCoordinationEvidenceSchema,
} from './candidate-contract.ts';
import { PublicationPublisherSchema } from './publisher-contract.ts';

export const PUBLICATION_RUNS_PAGE_SCHEMA = 'publication-runs/v2';

export const PublicationCursorSchema = z
  .string()
  .regex(/^(?:v1-[0-9]{20}|v2-[0-9]{20}-[0-9a-f]{64})$/);
export type PublicationCursor = z.infer<typeof PublicationCursorSchema>;

/** Why a cursor must be replayed from `null`; `journal-changed` alone is retried with the same cursor. */
export const CursorResetReasonSchema = z.enum([
  'ahead-of-head',
  'anchor-missing',
  'anchor-changed',
  'unverified-cursor',
  'journal-changed',
]);
export type CursorResetReason = z.infer<typeof CursorResetReasonSchema>;

const PublicationStageSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const PublicationEventIdSchema = z.string().regex(/^release-publication-[0-9a-f]{64}$/);
const PublicationTransitionOrdinalSchema = z.number().int().nonnegative();

/** What the publisher says about a stage in its own words: for a failed one, why it failed. */
export const PUBLICATION_STAGE_DETAIL_MAX = 512;
const PublicationStageDetailSchema = z.string().min(1).max(PUBLICATION_STAGE_DETAIL_MAX);

export const PublicationPlannedStagesSchema = z
  .array(PublicationStageSchema)
  .min(1)
  .max(24)
  .refine((stages) => new Set(stages).size === stages.length, {
    error: 'a publication declares each of its stages once',
  });
export type PublicationPlannedStages = z.infer<typeof PublicationPlannedStagesSchema>;

const PublicationEvidenceBaseShape = {
  /** The run that actually published, when there is one to point at. */
  ci: z.url().max(512).nullable().default(null),
  /** Where the published thing can be seen, when it can. */
  release: z.url().max(512).nullable().default(null),
  /** Private observer mapping, never copied into package metadata or CI artifacts. */
  taskResultBuilds: z.array(z.unknown()).min(1).max(64).optional(),
  taskResults: z.array(z.unknown()).min(1).max(64).optional(),
};

export const PublicationEvidenceSchema = z.object({
  ...PublicationEvidenceBaseShape,
  /** Provider/registry coordination, when a declared observer owns the run. */
  coordination: PublicationCoordinationEvidenceSchema.nullable().default(null),
});
const StrictPublicationEvidenceSchema = z.strictObject({
  ...PublicationEvidenceBaseShape,
  coordination: StrictPublicationCoordinationEvidenceSchema.nullable().default(null),
});
export type PublicationEvidence = z.infer<typeof PublicationEvidenceSchema>;

const ReleasePublicationEventPayloadCommonShape = {
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(1),
  /**
   * `running` while a stage is in flight, then one terminal state for the run.
   * There is deliberately no `rolled-back`: a published version is replaced,
   * never withdrawn, and offering the word would invite the belief.
   */
  state: z.enum(['running', 'verified', 'failed', 'superseded']),
  stage: PublicationStageSchema,
  transitionOrdinal: PublicationTransitionOrdinalSchema,
  plannedStages: PublicationPlannedStagesSchema,
  version: z.string().min(1).max(64),
  /** The tag the publication is cut from, when the project cuts one. */
  tag: z.string().min(1).max(128).nullable().default(null),
  /** How long this stage took, when the caller measured it. */
  durationMs: z.number().int().nonnegative().nullable().default(null),
  /** The publisher's account of this stage; a failed run names the command and tests that failed. */
  detail: PublicationStageDetailSchema.optional(),
  /** What the publisher declares this version is for, in the form an application release uses. */
  releaseIntent: ReleaseIntentDeclarationSchema.optional(),
  /** 1-based attempt number for this publication target since its last verified run. */
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  /** The process that conducts the run, when the conductor named itself. */
  publisher: PublicationPublisherSchema.optional(),
  /** Working directory (checkout root) the publication was conducted from, when known. */
  cwd: z.string().min(1).max(4096).nullable().optional(),
  /** When the stage that publishes ended; absent while it has not, and when the publisher does not say. */
  publishedAt: UtcInstantSchema.optional(),
  /** The stage the release goes on with, when a part of it was asked to stop here. */
  pausedBefore: PublicationStageSchema.optional(),
};

function refinePublicationEventPayload(
  value: {
    plannedStages: string[];
    stage: string;
    transitionOrdinal: number;
    pausedBefore?: string | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (!value.plannedStages.includes(value.stage)) {
    context.addIssue({
      code: 'custom',
      path: ['stage'],
      message: `a publication cannot be in a stage it did not declare: ${value.stage}`,
    });
  }
  if (
    value.pausedBefore !== undefined &&
    !value.plannedStages.includes(value.pausedBefore)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['pausedBefore'],
      message: `a publication cannot go on with a stage it did not declare: ${value.pausedBefore}`,
    });
  }
  if (value.transitionOrdinal > value.plannedStages.length) {
    context.addIssue({
      code: 'custom',
      path: ['transitionOrdinal'],
      message: 'a publication cannot be past the last stage it declared',
    });
  }
}

export const ReleasePublicationEventPayloadSchema = z
  .object({
    ...ReleasePublicationEventPayloadCommonShape,
    releaseContent: ReleaseContentSchema.optional(),
    /** Who initiated this publication run, when recorded. */
    actor: ActorSchema.optional(),
    evidence: PublicationEvidenceSchema,
  })
  .superRefine(refinePublicationEventPayload);

const StrictReleasePublicationEventPayloadSchema = z
  .strictObject({
    ...ReleasePublicationEventPayloadCommonShape,
    releaseContent: StrictReleaseContentSchema.optional(),
    actor: StrictActorSchema.optional(),
    evidence: StrictPublicationEvidenceSchema,
  })
  .superRefine(refinePublicationEventPayload);

export type ReleasePublicationEventPayload = z.infer<
  typeof ReleasePublicationEventPayloadSchema
>;

const ReleasePublicationEventCommonShape = {
  eventId: PublicationEventIdSchema,
  eventType: z.literal('release.publication/v1'),
  occurredAt: UtcInstantSchema,
  invocationId: z.uuid(),
  attemptId: z.null(),
  sha: GitShaSchema,
};

function refinePublicationEvent(
  event: {
    sha: string;
    payload: {
      version: string;
      releaseContent?: z.infer<typeof ReleaseContentSchema>;
      productRelease?: z.infer<typeof ProductPublicationSchema>;
    };
  },
  context: z.RefinementCtx,
): void {
  if (!event.payload.releaseContent) return;
  try {
    assertReleaseContentIdentity(event.payload.releaseContent, {
      sha: event.sha,
      version: event.payload.version,
      ...(event.payload.productRelease
        ? { unitId: event.payload.productRelease.release.unit.id }
        : {}),
    });
  } catch (error) {
    context.addIssue({
      code: 'custom',
      path: ['payload', 'releaseContent'],
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export const ReleasePublicationEventSchema = z
  .object({
    ...ReleasePublicationEventCommonShape,
    observation: ReleasePublicationIdentitySchema,
    payload: ReleasePublicationEventPayloadSchema,
  })
  .superRefine(refinePublicationEvent);

/** Strict producer-side publication event schema enforced by `publicationEvent`. */
export const StrictReleasePublicationEventSchema = z
  .strictObject({
    ...ReleasePublicationEventCommonShape,
    observation: StrictReleasePublicationIdentitySchema,
    payload: StrictReleasePublicationEventPayloadSchema,
  })
  .superRefine(refinePublicationEvent);

export type ReleasePublicationEvent = z.infer<typeof ReleasePublicationEventSchema>;

export const PublicationRunSchema = z.object({
  productRelease: ProductPublicationSchema.optional(),
  releaseContent: ReleaseContentSchema.optional(),
  identity: ReleasePublicationIdentitySchema,
  invocationId: z.uuid(),
  sha: GitShaSchema,
  version: z.string().min(1).max(64),
  tag: z.string().min(1).max(128).nullable(),
  plannedStages: PublicationPlannedStagesSchema,
  /** `running` until a terminal transition arrives for the run. */
  state: z.enum(['running', 'verified', 'failed', 'superseded']),
  /** The stage the run is in, or the one it stopped at. */
  stage: PublicationStageSchema,
  startedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative().nullable(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  actor: ActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  /** Working directory (checkout root) the publication was conducted from, when known. */
  cwd: z.string().min(1).max(4096).nullable().optional(),
  /** When the version came out; `null` while it has not, and when the publisher does not say. */
  publishedAt: UtcInstantSchema.nullable().default(null),
  /** The stage a release made in parts goes on with; `null` unless it stands between two parts. */
  pausedBefore: PublicationStageSchema.nullable().default(null),
  evidence: PublicationEvidenceSchema,
  releaseIntent: ReleaseIntentDeclarationSchema.optional(),
  stages: z.array(
    z.object({
      /** The publisher's stable event identity and ordinal, and its physical journal order. */
      eventId: PublicationEventIdSchema,
      transitionOrdinal: PublicationTransitionOrdinalSchema,
      ownerCursor: ObservationJournalCursorSchema,
      stage: PublicationStageSchema,
      state: z.enum(['running', 'verified', 'failed', 'superseded']),
      occurredAt: UtcInstantSchema,
      durationMs: z.number().int().nonnegative().nullable(),
      detail: PublicationStageDetailSchema.optional(),
    }),
  ),
});
export type PublicationRun = z.infer<typeof PublicationRunSchema>;

export const PublicationRunsPageSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    runs: z.array(PublicationRunSchema),
    nextCursor: z.string().nullable(),
    /**
     * How many journal records this page folded, and whether they were all of
     * them.
     *
     * The bound is on records and the answer is in runs, so the two numbers do
     * not correspond: fifty records fold into however many runs wrote them, and
     * a run whose transitions straddle the boundary is shown half finished. A
     * page that does not say so reads exactly like the ledger.
     */
    recordsRead: z.number().int().nonnegative(),
    complete: z.boolean(),
  }),
  z.object({
    status: z.literal('expired-cursor'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    firstAvailableCursor: z.string().nullable(),
  }),
  z.object({
    status: z.literal('cursor-reset'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    reason: CursorResetReasonSchema,
    headCursor: z.string().nullable(),
    firstAvailableCursor: z.string().nullable(),
  }),
  z.object({
    status: z.literal('oversized'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    maxBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
    cursor: ObservationJournalCursorSchema.nullable(),
  }),
]);
export type PublicationRunsPage = z.infer<typeof PublicationRunsPageSchema>;

export const PublicationRunSearchSchema = z.object({
  status: z.literal('ok'),
  schema: z.literal('publication-run-search/v2'),
  runs: z.array(PublicationRunSchema),
  recordsRead: z.number().int().nonnegative(),
  /**
   * Whether the search reached the end of the ledger.
   *
   * `false` turns an empty `runs` from "not in the ledger" into "not in the
   * part that was read", and those are opposite answers. It is the same
   * distinction the page needs, one level up: a search that stopped at its
   * bound has measured a subset and must not be read as having measured the
   * whole.
   */
  complete: z.boolean(),
  /** Where to resume when the search stopped at its bound. */
  nextCursor: z.string().nullable(),
});
export type PublicationRunSearch = z.infer<typeof PublicationRunSearchSchema>;
