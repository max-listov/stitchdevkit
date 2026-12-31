import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import {
  ReleaseAttemptNumberSchema,
  ReleaseOperatorTimingSchema,
} from '../../../src/release-observability.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { FailedRoleLogTailSchema } from '../cli/failed-role-logs.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import { ReleaseContentSchema } from '../release/content-contract.ts';
import { ReleaseIntentEvidenceSchema } from '../release/intent-evidence.ts';
import { ReleaseLogArtifactEvidenceSchema } from '../release/log-artifact-contract.ts';
import { RuntimePublicationEvidenceSchema } from '../runtime/publication-evidence.ts';
import { AbandonmentSchema } from './abandonment-contract.ts';
import { CleanupReportSchema } from './cleanup-schema.ts';
import {
  ContentMutationEvidenceSchema,
  ContentMutationProgressEvidenceSchema,
  DatabaseMutationEvidenceSchema,
} from './database-evidence-schema.ts';
import {
  ArtifactOperationEvidenceSchema,
  ProbeAttemptEvidenceSchema,
  ReleaseVerificationSchema,
} from './evidence-schema.ts';
import { ReleasePlannedStagesSchema } from './planned-stages.ts';
import { PrepareCacheEvidenceSchema } from './prepare-cache-evidence.ts';
import { RecordedRecoveryReasonSchema } from './recovery-reason.ts';
import { ReleaseCommandSchema } from './release-command-name.ts';
import { RollbackEvidenceSchema } from './rollback-evidence.ts';
import {
  BuildCacheEvidenceSchema,
  CommandWorkSummarySchema,
  GateCacheEvidenceSchema,
  ReleaseGateEvidenceSchema,
  ReleaseStageSchema,
  ReleaseStageTimingSchema,
  SlowestCommandsSchema,
  WorkspaceSyncOutcomeSchema,
} from './schema-core.ts';
import { releaseVerificationMismatch } from './verification-evidence.ts';

/**
 * When *this* transition happened, as opposed to when the run began.
 *
 * Every attempt written while a run is in flight has `finishedAt: null`, so the
 * observation lane fell back to `startedAt` and stamped every one of a
 * nine-minute run's eight transitions with the same moment — the moment the run
 * started. A lane that has sequence and cursors was therefore useless for
 * chronology, while the only source that did have the durations, the attempt's
 * own stage timings, has no cursors.
 *
 * Defaulted, because an attempt written before this field still has to parse
 * and still has to project exactly as it did: re-reading an old lane must not
 * produce different event ids for events already recorded.
 */
const TransitionAtSchema = UtcInstantSchema.nullable().default(null);

/**
 * Which transition this is, counted by the engine that is making it.
 *
 * It used to be derived by the projection from the number of *finished* stages,
 * which is one less than the stage now running — so the lane named the stage
 * that had just ended, the first stage occupied two transitions and the longest
 * occupied none. On a run whose longest stage takes minutes, that is the whole
 * question a reader has, unanswered. Defaulted for the same reason as above.
 */
const TransitionOrdinalSchema = z.number().int().nonnegative().nullable().default(null);

/**
 * Why the observational invocation index could not be published.
 *
 * `null` means there is nothing to report: either the pointer was written, or
 * this attempt carries no operator invocation to index. Recorded because the
 * failure is otherwise invisible exactly when it matters — the watcher finds no
 * pointer, reports `observation-failed`, and the operator looks for a broken
 * release instead of a broken index. The same rule the engine already applies
 * to anything it writes outside itself: say so rather than only logging it.
 */
export const InvocationIndexFailureSchema = z
  .object({
    detail: z.string().min(1),
    observedAt: UtcInstantSchema,
  })
  .nullable();

const LifecycleNotificationEvidenceSchema = z.strictObject({
  delivery: z.enum(['not-configured', 'not-applicable', 'delivered', 'failed']),
  detail: z.string().min(1).nullable(),
});

export const ObservationFailureSchema = z
  .object({ detail: z.string().min(1), observedAt: UtcInstantSchema })
  .nullable();

/*
 * The fields an attempt and a verified lifecycle receipt carry with one definition. A field
 * added here is added to both documents; a field that differs between them (its optionality, its
 * default, its wording) stays on the schema that differs.
 */
const RunEvidenceFields = {
  runtimePublication: RuntimePublicationEvidenceSchema.optional(),
  productRelease: ProductPublicationSchema.optional(),
  releaseContent: ReleaseContentSchema,
  attemptId: z.uuid(),
  invocationId: ReleaseInvocationIdSchema.nullable().optional(),
  actor: ActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  operatorTiming: ReleaseOperatorTimingSchema.optional(),
  observation: ReleaseObservationIdentitySchema.nullable().default(null),
  sha: GitShaSchema,
  previousSha: GitShaSchema.nullable(),
  servingDigest: Sha256HexSchema.nullable().default(null),
  publication: RevisionPublicationReceiptContextSchema.nullable().default(null),
  candidateSealReused: z.boolean().nullable().default(null),
  database: DatabaseMutationEvidenceSchema,
  content: ContentMutationEvidenceSchema.nullable().default(null),
  contentProgress: ContentMutationProgressEvidenceSchema.nullable().default(null),
  releaseIntent: ReleaseIntentEvidenceSchema.default({ status: 'not-provided' }),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  invocationIndexFailure: InvocationIndexFailureSchema.default(null),
  observationFailure: ObservationFailureSchema.default(null),
  logArtifacts: z.array(ReleaseLogArtifactEvidenceSchema).default([]),
  /* Outcome of mirroring the release into the declared working clone. */
  workspace: WorkspaceSyncOutcomeSchema.nullable().default(null),
  /* Whether preparation actually ran the install instead of a cache restore. */
  coldPrepare: z.boolean().nullable().default(null),
  prepareCache: PrepareCacheEvidenceSchema.nullable().default(null),
  /* Same slot as the receipt's: a value assembled and then dropped by a schema
   * that did not know it is the quietest way to lose a measurement. */
  prepareOperations: z
    .array(
      z.object({ id: z.string().min(1), durationMs: z.number().int().nonnegative() }),
    )
    .default([]),
  /**
   * The work the stage did, counted from its own commands.
   *
   * A remainder says how much was not seen; this says what it was. The
   * unaccounted eighty-one percent of one prepare turned out to be twenty-four
   * commands totalling two hundred and sixty-four seconds inside a
   * hundred-and-fourteen second stage — gates and builds in parallel waves.
   * The total exceeding the stage is the answer, not an error.
   */
  prepareCommands: CommandWorkSummarySchema,
  /* The release's most expensive commands, measured from the stage log. */
  slowestCommands: SlowestCommandsSchema,
  /* Per-declared-cache: whether the gate tool's cache was restored warm. */
  gateCaches: GateCacheEvidenceSchema,
  buildCaches: BuildCacheEvidenceSchema,
  buildInputFingerprints: z.record(z.string(), Sha256HexSchema).default({}),
};

const ReleaseAttemptBaseSchema = z.object({
  ...RunEvidenceFields,
  schemaVersion: z.literal(2),
  availability: ReleaseAvailabilityEvidenceSchema.default({
    status: 'unavailable',
    targetBindingStrategy: 'disruptive',
    interruptionMs: null,
    reason: 'This historical attempt did not record availability evidence.',
  }),
  command: ReleaseCommandSchema,
  currentSha: GitShaSchema.nullable(),
  /**
   * `abandoned` is terminal and is never written by the run it describes.
   *
   * A run whose process stops existing writes nothing more — no failure, no
   * interruption — so the attempt it left behind says `running` forever, and so
   * does every projection of it. Measured on a live node: four transitions in
   * seventeen seconds, then silence, and half an hour later the lane still
   * reported the run as in flight while the *next* run on the same deployment
   * had already reached `verified`. Two concurrent runs on one deployment is
   * not a state that exists; it was one closed run and one that nothing could
   * close.
   *
   * So the next run on the same deployment closes it, which is the earliest
   * moment anybody is both looking and entitled to speak. Deliberately not a
   * silence threshold: a threshold picked by a reader is either shorter than a
   * slow stage or too long to be worth having, and either way it reports a
   * guess as somebody else's state.
   */
  status: z.enum(['running', 'rehearsed', 'verified', 'failed', 'abandoned']),
  stage: ReleaseStageSchema,
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema.nullable(),
  transitionAt: TransitionAtSchema,
  transitionOrdinal: TransitionOrdinalSchema,
  failureCount: z.number().int().nonnegative(),
  failureKind: z.string().min(1).nullable(),
  /**
   * The refusal in its own words, and not only the class it belongs to.
   *
   * `failureKind` names a constructor — an activation refused by a binding
   * mismatch and one refused by an unhealthy process are both `AggregateError`
   * — so an attempt read afterwards could say that the release failed and never
   * which check stopped it. Defaulted, because an attempt written by an older
   * engine still has to parse.
   */
  failureDetail: z.string().min(1).nullable().default(null),
  failedRoleLogs: z.array(FailedRoleLogTailSchema).optional(),
  recovery: z.enum(['not-needed', 'rolled-back', 'manual-required', 'unavailable']),
  /**
   * What a person has to do, when the engine has decided it cannot.
   *
   * `manual-required` names a state and not an action, and an operator reading
   * it at 3am is owed the difference. It reached a live host with no named step
   * anywhere in the attempt, so the next move had to be reconstructed from the
   * source. Empty for every other recovery value, because there is nothing to
   * do; defaulted so an attempt written by an older engine still parses.
   */
  recoverySteps: z.array(z.string().min(1)).default([]),
  /**
   * Why `recovery` is `manual-required`, from a closed list, for a program to act on;
   * `recoverySteps` stays the text for a person. Empty for every other recovery value;
   * defaulted so an attempt written by an older engine still parses.
   */
  recoveryReasons: z.array(RecordedRecoveryReasonSchema).default([]),
  candidateDigest: Sha256HexSchema.nullable(),
  candidateReused: z.boolean(),
  plan: ComponentReleasePlanSchema.nullable(),
  gateEvidence: ReleaseGateEvidenceSchema.nullable(),
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  stages: z.array(ReleaseStageTimingSchema),
  cleanup: CleanupReportSchema.nullable(),
  rollback: RollbackEvidenceSchema.optional(),
  freshVerification: z
    .object({
      sha: GitShaSchema,
      startedAt: UtcInstantSchema,
      finishedAt: UtcInstantSchema,
      durationMs: z.number().int().nonnegative(),
    })
    .nullable(),
  /**
   * Why this attempt is terminal, when nothing it did made it so.
   *
   * `lastTrustworthyAt` is the last moment the run is known to have been alive.
   * `finishedAt` is set to it rather than to the moment of closing, because a
   * duration measured to the closing would be invented: a run that died in its
   * first second would be reported as having lasted however long it took
   * somebody to start the next one.
   */
  abandonment: AbandonmentSchema.default(null),
  /**
   * Whether the transition reached whoever subscribed, and why not.
   *
   * Recorded rather than only logged, and never allowed to change the release:
   * the journal is the truth and the notification is a courtesy, so a bus that
   * was down leaves a run that succeeded and a reader who catches up by cursor.
   * `not-configured` is the honest answer for a run nobody asked to publish,
   * and it is the value a historical attempt reads as.
   */
  lifecycleNotification: LifecycleNotificationEvidenceSchema.default({
    delivery: 'not-configured',
    detail: null,
  }),
  probeAttempts: z.record(z.string(), z.number().int().min(1)).default({}),
  probeAttemptEvidence: z
    .record(z.string(), z.array(ProbeAttemptEvidenceSchema).min(1))
    .default({}),
  /* The branch HEAD a dirty-tree snapshot was taken over; null for a commit. */
  snapshotBase: GitShaSchema.nullable().default(null),
  /* The first parent continuing production history; null for a commit. */
  snapshotParent: GitShaSchema.nullable().default(null),
});

export const ReleaseAttemptSchema = ReleaseAttemptBaseSchema.superRefine(
  (attempt, context) => {
    if (attempt.rollback) {
      const { retainedAttemptId, verification } = attempt.rollback;
      const fresh = attempt.freshVerification;
      const complete = attempt.finishedAt;
      const verified = verification.status === 'verified';
      if (
        attempt.command !== 'rollback' ||
        retainedAttemptId === attempt.attemptId ||
        (attempt.status === 'verified') !== verified ||
        (attempt.status === 'running' &&
          (complete !== null || verification.status !== 'pending')) ||
        (attempt.status === 'failed' &&
          (!complete ||
            !attempt.failureDetail ||
            attempt.failureCount < 1 ||
            (verification.status !== 'failed' && verification.status !== 'not-run'))) ||
        (verified &&
          (!fresh ||
            !complete ||
            attempt.failureCount !== 0 ||
            verification.report.sha !== attempt.sha ||
            verification.report.logWindow !== 'verification' ||
            attempt.currentSha !== attempt.sha ||
            fresh.sha !== attempt.sha ||
            Date.parse(fresh.startedAt) < Date.parse(attempt.startedAt) ||
            Date.parse(verification.report.verifiedAt) < Date.parse(fresh.startedAt) ||
            Date.parse(verification.report.verifiedAt) > Date.parse(fresh.finishedAt) ||
            Date.parse(complete) < Date.parse(fresh.finishedAt)))
      ) {
        context.addIssue({
          code: 'custom',
          path: ['rollback'],
          message: 'rollback verification must belong to this exact serving attempt',
        });
      }
    }
    if (!attempt.plannedStages) return;
    const routeStages = attempt.stages.filter((stage) => stage.id !== 'cleanup');
    for (const [index, stage] of routeStages.entries()) {
      if (attempt.plannedStages[index] !== stage.id) {
        context.addIssue({
          code: 'custom',
          path: ['stages', index, 'id'],
          message: 'completed route stages must be a prefix of plannedStages',
        });
      }
    }
    const cleanupIndex = attempt.stages.findIndex((stage) => stage.id === 'cleanup');
    if (cleanupIndex >= 0 && cleanupIndex !== attempt.stages.length - 1) {
      context.addIssue({
        code: 'custom',
        path: ['stages', cleanupIndex, 'id'],
        message: 'cleanup must be the terminal completed stage',
      });
    }
  },
);

export type ReleaseAttempt = z.infer<typeof ReleaseAttemptSchema>;

export const ReleaseLifecycleReceiptSchema = z
  .object({
    ...RunEvidenceFields,
    /** The fresh verification the receipt froze when it was issued. */
    verificationReport: ReleaseVerificationSchema,
    schemaVersion: z.literal(3),
    availability: ReleaseAvailabilityEvidenceSchema,
    command: z.enum(['auto', 'deploy']),
    status: z.literal('verified'),
    candidateDigest: Sha256HexSchema,
    candidateReused: z.boolean().default(false),
    plan: ComponentReleasePlanSchema,
    gateEvidence: ReleaseGateEvidenceSchema,
    processActivation: ProcessActivationEvidenceSchema.nullable().default(null),
    stages: z.array(ReleaseStageTimingSchema).min(1),
    cleanup: CleanupReportSchema,
    freshVerification: z.object({
      sha: GitShaSchema,
      startedAt: UtcInstantSchema,
      finishedAt: UtcInstantSchema,
      durationMs: z.number().int().nonnegative(),
    }),
    artifactOperations: z.array(ArtifactOperationEvidenceSchema).default([]),
    verifiedAt: UtcInstantSchema,
  })
  .superRefine((receipt, context) => {
    const mismatch = releaseVerificationMismatch(receipt, receipt.verificationReport);
    if (mismatch) {
      context.addIssue({
        code: 'custom',
        path: ['verificationReport'],
        message: mismatch,
      });
    }
    const seen = new Set<string>();
    for (const [index, stage] of receipt.stages.entries()) {
      if (seen.has(stage.id)) {
        context.addIssue({
          code: 'custom',
          path: ['stages', index, 'id'],
          message: `duplicate lifecycle stage id: ${stage.id}`,
        });
      }
      seen.add(stage.id);
      if (receipt.plannedStages && receipt.plannedStages[index] !== stage.id) {
        context.addIssue({
          code: 'custom',
          path: ['stages', index, 'id'],
          message: 'completed lifecycle stages differ from plannedStages',
        });
      }
    }
    if (receipt.plannedStages && receipt.plannedStages.length !== receipt.stages.length) {
      context.addIssue({
        code: 'custom',
        path: ['plannedStages'],
        message: 'verified lifecycle plannedStages must match completed stages exactly',
      });
    }
    if (receipt.freshVerification.sha !== receipt.sha) {
      context.addIssue({
        code: 'custom',
        path: ['freshVerification', 'sha'],
        message: 'fresh verification SHA differs from lifecycle SHA',
      });
    }
  });
export type ReleaseLifecycleReceipt = z.infer<typeof ReleaseLifecycleReceiptSchema>;
