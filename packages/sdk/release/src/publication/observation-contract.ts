import { z } from 'zod';
import {
  ReleaseActorSchema,
  ReleaseAttemptNumberSchema,
} from '../../../src/release-actor.ts';
import { ReleaseTimingBreakdownSchema } from '../../../src/release-observability.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleasePublicationIdentitySchema } from '../contract/observation.ts';
import { ObservationJournalCursorSchema } from '../node/observation/journal-cursor.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from '../release/content-contract.ts';
import { ReleaseIntentDeclarationSchema } from '../release/intent-evidence.ts';
import { PublicationCoordinationEvidenceSchema } from './candidate-contract.ts';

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

export const PublicationEvidenceSchema = z.strictObject({
  /** The run that actually published, when there is one to point at. */
  ci: z.url().max(512).nullable().default(null),
  /** Where the published thing can be seen, when it can. */
  release: z.url().max(512).nullable().default(null),
  /** Provider/registry coordination, when a declared observer owns the run. */
  coordination: PublicationCoordinationEvidenceSchema.nullable().default(null),
  /** Private observer mapping, never copied into package metadata or CI artifacts. */
  taskResultBuilds: z.array(z.unknown()).min(1).max(64).optional(),
  taskResults: z.array(z.unknown()).min(1).max(64).optional(),
});
export type PublicationEvidence = z.infer<typeof PublicationEvidenceSchema>;

export const ReleasePublicationEventPayloadSchema = z
  .strictObject({
    productRelease: ProductPublicationSchema.optional(),
    releaseContent: ReleaseContentSchema.optional(),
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
    /** Who initiated this publication run, when recorded. */
    actor: ReleaseActorSchema.optional(),
    /** 1-based attempt number for this publication target since its last verified run. */
    attemptNumber: ReleaseAttemptNumberSchema.optional(),
    evidence: PublicationEvidenceSchema,
  })
  .superRefine((value, context) => {
    if (!value.plannedStages.includes(value.stage)) {
      context.addIssue({
        code: 'custom',
        path: ['stage'],
        message: `a publication cannot be in a stage it did not declare: ${value.stage}`,
      });
    }
    if (value.transitionOrdinal > value.plannedStages.length) {
      context.addIssue({
        code: 'custom',
        path: ['transitionOrdinal'],
        message: 'a publication cannot be past the last stage it declared',
      });
    }
  });
export type ReleasePublicationEventPayload = z.infer<
  typeof ReleasePublicationEventPayloadSchema
>;

export const ReleasePublicationEventSchema = z
  .strictObject({
    eventId: PublicationEventIdSchema,
    eventType: z.literal('release.publication/v1'),
    occurredAt: UtcInstantSchema,
    observation: ReleasePublicationIdentitySchema,
    invocationId: z.uuid(),
    attemptId: z.null(),
    sha: GitShaSchema,
    payload: ReleasePublicationEventPayloadSchema,
  })
  .superRefine((event, context) => {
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
  });
export type ReleasePublicationEvent = z.infer<typeof ReleasePublicationEventSchema>;

export const PublicationRunSchema = z.strictObject({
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
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  evidence: PublicationEvidenceSchema,
  releaseIntent: ReleaseIntentDeclarationSchema.optional(),
  stages: z.array(
    z.strictObject({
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
  z.strictObject({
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
  z.strictObject({
    status: z.literal('expired-cursor'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    firstAvailableCursor: z.string().nullable(),
  }),
  z.strictObject({
    status: z.literal('cursor-reset'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    reason: CursorResetReasonSchema,
    headCursor: z.string().nullable(),
    firstAvailableCursor: z.string().nullable(),
  }),
  z.strictObject({
    status: z.literal('oversized'),
    schema: z.literal(PUBLICATION_RUNS_PAGE_SCHEMA),
    maxBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
    cursor: ObservationJournalCursorSchema.nullable(),
  }),
]);
export type PublicationRunsPage = z.infer<typeof PublicationRunsPageSchema>;

export const PublicationRunSearchSchema = z.strictObject({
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
