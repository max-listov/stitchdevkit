import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { BuildAdmissionContextSchema } from '../build/build-admission-contract.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { GateMeasurementSchema } from '../plan/gate-measurement-contract.ts';

/**
 * The progress of one release as events a program reads, `release-progress/v1`.
 *
 * The terminal lines an operator reads are rendered from these same events
 * (`renderReleaseProgress`), so the stream and the text cannot say different
 * things, and a watcher keys on `kind` instead of on the words of a line. The
 * stream carries names, codes, durations and references — never a command's
 * output: that stays in the terminal and, for a gate, in the gate's own file.
 */
export const RELEASE_PROGRESS_SCHEMA = 'release-progress/v1';

/** Characters of one command line or failure message in an event. */
export const RELEASE_PROGRESS_TEXT_MAX = 400;

/** Seconds of silence after which the stream says the operator is still alive. */
export const RELEASE_PROGRESS_HEARTBEAT_MS = 60_000;

const TextSchema = z.string().max(RELEASE_PROGRESS_TEXT_MAX);
const DurationSchema = z.number().int().nonnegative();

/** Where the release is: naming and planning, the operator's own gates, or the node. */
const ReleaseProgressPhaseSchema = z.enum(['plan', 'local', 'node']);
export type ReleaseProgressPhase = z.infer<typeof ReleaseProgressPhaseSchema>;

const StageSchema = z.string().min(1).max(100).nullable();

/**
 * How the run named its product release, in the words candidate preparation uses: `bumped`
 * committed a new version and tagged it, `tagged` tagged a version already committed, `current`
 * and `unchanged` found the name already in place. A release refused after `bumped` leaves that
 * commit behind.
 */
const ReleaseProgressNamingSchema = z.enum(['bumped', 'tagged', 'current', 'unchanged']);
export type ReleaseProgressNaming = z.infer<typeof ReleaseProgressNamingSchema>;

const Envelope = {
  schema: z.literal(RELEASE_PROGRESS_SCHEMA),
  /** Position in this stream, from 1, without gaps. */
  seq: z.number().int().positive(),
  at: UtcInstantSchema,
  invocationId: ReleaseInvocationIdSchema,
  phase: ReleaseProgressPhaseSchema,
};

/** A byte range of a file on the operator's machine that holds what the event only names. */
const ReleaseProgressOutputReferenceSchema = z.object({
  file: z.string().min(1),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
});

const ReleaseProgressFailureSchema = z.object({
  /** The engine's own refusal code when it has one (`gate-failed`, `systemd-unit-not-active`). */
  code: z.string().min(1).max(200),
  message: TextSchema,
  output: ReleaseProgressOutputReferenceSchema.optional(),
});

const ReleaseProgressOutcomeSchema = z.enum([
  'released',
  'no-op',
  /** Stopped before the node was asked to do anything. */
  'refused-before-production',
  /** Stopped on the node before anything production serves was changed. */
  'refused-before-mutation',
  /** Production was changed and the engine put the previous release back. */
  'restored',
  'manual-required',
  /** The evidence the operator holds does not settle which of the above it was. */
  'unknown',
]);

const ReleaseProgressNextActionSchema = z.enum([
  'none',
  'fix-and-retry',
  'follow-recovery-steps',
  'read-terminal-result',
]);

/**
 * The last event of a stream: how the attempt ended, as the operator's result says it did.
 *
 * Named on its own because it also travels: an outcome the node never saw — a release refused
 * before its launcher was invoked — reaches the deployment's release journal as this event,
 * carried inside the lifecycle record (`operatorOutcome`), so the stream and the journal hold
 * one record of one ending rather than two descriptions that could drift apart.
 */
export const ReleaseAttemptFinishedEventSchema = z.object({
  ...Envelope,
  kind: z.literal('attempt.finished'),
  outcome: ReleaseProgressOutcomeSchema,
  sha: GitShaSchema.nullable(),
  /** True, false, or null when the evidence does not settle it. */
  productionTouched: z.boolean().nullable(),
  stoppedAt: z
    .object({
      phase: ReleaseProgressPhaseSchema,
      stage: StageSchema,
      gate: z.string().min(1).nullable(),
    })
    .nullable(),
  release: z
    .object({ tag: z.string().min(1), naming: ReleaseProgressNamingSchema })
    .nullable(),
  failure: ReleaseProgressFailureSchema.nullable(),
  downtimeMs: DurationSchema.nullable(),
  durationMs: DurationSchema,
  nextAction: ReleaseProgressNextActionSchema,
  /** Written by `deploy result` for an attempt whose operator ended without closing it. */
  closedBy: z.enum(['operator', 'terminal-result']),
});
export type ReleaseAttemptFinishedEvent = z.infer<
  typeof ReleaseAttemptFinishedEventSchema
>;

export const ReleaseProgressEventSchema = z.discriminatedUnion('kind', [
  z.object({
    ...Envelope,
    kind: z.literal('attempt.started'),
    command: z.enum(['deploy', 'rollback']),
    transport: z.string().min(1),
    eventsFile: z.string().min(1),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('release.named'),
    tag: z.string().min(1),
    version: z.string().min(1),
    naming: ReleaseProgressNamingSchema,
    carriedNotesFrom: z.string().min(1).optional(),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('wave.started'),
    wave: z.number().int().positive(),
    of: z.number().int().positive(),
    gates: z.array(z.string().min(1)),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('wave.finished'),
    wave: z.number().int().positive(),
    of: z.number().int().positive(),
    outcome: z.enum(['passed', 'failed']),
    durationMs: DurationSchema,
  }),
  z.object({
    ...Envelope,
    kind: z.literal('gate.finished'),
    gate: z.string().min(1),
    command: TextSchema,
    outcome: z.enum(['passed', 'failed', 'satisfied']),
    exitCode: z.number().int().nullable(),
    /** From the gate's turn in its wave to its end: `queuedMs` of waiting, then its work. */
    durationMs: DurationSchema,
    queuedMs: GateMeasurementSchema.shape.queuedMs.optional(),
    admission: GateMeasurementSchema.shape.admission.optional(),
    peakRssBytes: GateMeasurementSchema.shape.peakRssBytes.optional(),
    failure: ReleaseProgressFailureSchema.optional(),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('stage.started'),
    stage: StageSchema,
    title: TextSchema,
  }),
  z.object({
    ...Envelope,
    kind: z.literal('stage.finished'),
    stage: StageSchema,
    /** The engine's own words for the duration, as the stage log records it. */
    title: TextSchema,
  }),
  z.object({
    ...Envelope,
    kind: z.literal('command.started'),
    stage: StageSchema,
    command: TextSchema,
    commandId: z.uuid().optional(),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('command.finished'),
    stage: StageSchema,
    command: TextSchema,
    commandId: z.uuid().optional(),
    exitCode: z.number().int().nullable(),
    durationMs: DurationSchema.optional(),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('build.admission'),
    stage: StageSchema,
    command: TextSchema,
    ...BuildAdmissionContextSchema.shape,
  }),
  z.object({
    ...Envelope,
    kind: z.literal('failure'),
    stage: StageSchema,
    message: TextSchema,
  }),
  /**
   * A sentence the engine printed for whoever watches the release, as it printed it
   * (`⚠ disruptive target-binding activation: service interruption is allowed and will be measured`).
   */
  z.object({
    ...Envelope,
    kind: z.literal('engine.said'),
    stage: StageSchema,
    line: TextSchema.min(1),
  }),
  /**
   * A named step of the engine's work inside a stage, by the path the engine names it with
   * (`quiesce/process-stop`). `outage` says the step ran while a maintenance window held the
   * service down: the terminal shows those, and the stream keeps every step.
   */
  z.object({
    ...Envelope,
    kind: z.literal('step.started'),
    stage: StageSchema,
    step: TextSchema.min(1),
    outage: z.boolean(),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('step.finished'),
    stage: StageSchema,
    step: TextSchema.min(1),
    durationMs: DurationSchema,
    /** How the step ended; absent when the stage log that carried it did not say. */
    outcome: z.enum(['passed', 'failed']).optional(),
    outage: z.boolean(),
  }),
  z.object({
    ...Envelope,
    kind: z.literal('heartbeat'),
    stage: StageSchema,
    elapsedMs: DurationSchema,
    sinceLastEventMs: DurationSchema,
    /** The step that was running when the stream fell silent, when one was. */
    step: TextSchema.min(1).optional(),
  }),
  /**
   * What the operator learned of the node's verdict, when it learned it: the line it printed,
   * and how long the node's own clock says the verdict had been written when it was read
   * (`nodeLagMs`), which is the delay the operator saw without comparing two machines' clocks.
   */
  z.object({
    ...Envelope,
    kind: z.literal('verdict'),
    outcome: z.enum(['verified', 'failed']),
    /** The line the operator was shown: `✓ production verified` or `✗ release <reason>`. */
    line: TextSchema.min(1),
    stage: StageSchema,
    lastCommand: TextSchema.nullable(),
    nodeLagMs: DurationSchema.nullable(),
  }),
  ReleaseAttemptFinishedEventSchema,
]);
export type ReleaseProgressEvent = z.infer<typeof ReleaseProgressEventSchema>;
