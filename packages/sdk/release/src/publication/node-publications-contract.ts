import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** How long a publication stays in the answer after its last word. */
export const NODE_PUBLICATION_RETENTION_MS = 10 * 60_000;

/**
 * `aborted`: the publisher is gone and never said how the run ended. `paused`: a part of the release is done
 * and the next one has not begun.
 */
export const NodePublicationStateSchema = z.enum([
  'running',
  'verified',
  'failed',
  'aborted',
  'paused',
]);
export type NodePublicationState = z.infer<typeof NodePublicationStateSchema>;

/**
 * What is known of the process that conducts the run. `unrecorded`: the record names none (it was
 * written by a DevKit older than 0.325.0 or by a script that calls `publication-observe` itself);
 * `unverifiable`: it names one this reader cannot check.
 */
export const NodePublicationPublisherSchema = z.enum([
  'alive',
  'gone',
  'unrecorded',
  'unverifiable',
]);
export type NodePublicationPublisher = z.infer<typeof NodePublicationPublisherSchema>;

/** The same release as another registry reports it, written by an observer and not by the publisher. */
export const NodePublicationMirrorSchema = z.strictObject({
  invocationId: z.uuid(),
  registry: z.string().min(1),
  stage: z.string().min(1),
  state: z.enum(['running', 'verified', 'failed', 'superseded']),
  updatedAt: UtcInstantSchema,
});
export type NodePublicationMirror = z.infer<typeof NodePublicationMirrorSchema>;

/**
 * How a planned stage went. `unrecorded`: the run went past it and the journal holds nothing of it,
 * because it was passed over or its record was lost, so nobody can call it passed.
 */
export const NodePublicationStageStatusSchema = z.enum([
  'pending',
  'running',
  'passed',
  'failed',
  'unrecorded',
]);
export type NodePublicationStageStatus = z.infer<typeof NodePublicationStageStatusSchema>;

/** A planned stage with its times, named as the steps of a run are (`RunProgressStep`). */
export const NodePublicationStageSchema = z.strictObject({
  name: z.string().min(1),
  /** 1-based position in the plan. */
  number: z.int().min(1),
  status: NodePublicationStageStatusSchema,
  startedAt: UtcInstantSchema.nullable(),
  finishedAt: UtcInstantSchema.nullable(),
  durationMs: z.int().min(0).nullable(),
});
export type NodePublicationStage = z.infer<typeof NodePublicationStageSchema>;

export const NodePublicationSchema = z.strictObject({
  invocationId: z.uuid(),
  projectId: z.string().min(1),
  /** Working directory (checkout root) the publication was conducted from; `null` when unrecorded. */
  cwd: z.string().min(1).max(4096).nullable().optional(),
  registry: z.string().min(1),
  packageName: z.string().min(1),
  version: z.string().min(1),
  tag: z.string().nullable(),
  sha: z.string().min(1),
  /** 1-based, since the last verified publication of the package. */
  attemptNumber: z.int().min(1).nullable(),
  /** Who started it; an agent carries its session in `address`. */
  actor: ActorSchema.nullable(),
  publisher: NodePublicationPublisherSchema,
  state: NodePublicationStateSchema,
  /** The stage the run is in, or the one it stopped at. */
  stage: z.string().min(1),
  /** When that stage began. */
  stageStartedAt: UtcInstantSchema.nullable(),
  plannedStages: z.array(z.string().min(1)).min(1),
  completedStages: z.int().min(0),
  /** Every planned stage in order, with its state and times. */
  stages: z.array(NodePublicationStageSchema).min(1),
  /** `null` when the beginning of the run is not in the part of the journal that was read. */
  startedAt: UtcInstantSchema.nullable(),
  updatedAt: UtcInstantSchema,
  /** When the version came out; `null` while it has not, and when the publisher does not say. */
  publishedAt: UtcInstantSchema.nullable(),
  /** `null` for a run in flight or paused, and for an aborted one: nobody recorded when it died. */
  finishedAt: UtcInstantSchema.nullable(),
  /** From the stage durations of the last verified publication of the package; `null` when unknown. */
  expectedFinishAt: UtcInstantSchema.nullable(),
  /** Why a failed stage failed, in the publisher's words. */
  detail: z.string().nullable(),
  mirrors: z.array(NodePublicationMirrorSchema),
});
export type NodePublication = z.infer<typeof NodePublicationSchema>;

export const NodePublicationSnapshotSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    /** Newest first; empty when nothing runs, a machine that never published included. */
    publications: z.array(NodePublicationSchema),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: z.enum(['journal-unreadable', 'record-invalid']),
    detail: z.string().min(1),
  }),
]);
export type NodePublicationSnapshot = z.infer<typeof NodePublicationSnapshotSchema>;
