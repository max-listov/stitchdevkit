import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import {
  ReleaseAttemptNumberSchema,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import { ReleaseTransitionSchema } from '../../../src/release-transition.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { SourceGateOperationSchema } from '../build/source-gate-timing.ts';
import { FailedRoleLogTailSchema } from '../cli/failed-role-logs.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { CleanupReportSchema } from '../engine/cleanup-schema.ts';
import { DatabaseMutationEvidenceSchema } from '../engine/database-evidence-schema.ts';
import {
  InvocationIndexFailureSchema,
  ObservationFailureSchema,
} from '../engine/outcome-schema.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import { PrepareCacheEvidenceSchema } from '../engine/prepare-cache-evidence.ts';
import { RecordedRecoveryReasonSchema } from '../engine/recovery-reason.ts';
import { RollbackEvidenceSchema } from '../engine/rollback-evidence.ts';
import {
  BuildCacheEvidenceSchema,
  ReleaseStageSchema,
  ReleaseStageTimingSchema,
  SlowestCommandsSchema,
  WorkspaceSyncOutcomeSchema,
} from '../engine/schema-core.ts';
import { ReleaseVerificationOperationSchema } from '../engine/verification-operation.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import { GateMeasurementSchema } from '../plan/gate-measurement-contract.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProcessActivationOperationTimingSchema } from '../process/process-activation-stop.ts';
import {
  ReleaseProcessActionMapSchema,
  ReleaseProcessDecisionMapSchema,
} from '../process/process-binding.ts';
import { RuntimePublicationEvidenceSchema } from '../runtime/publication-evidence.ts';
import { PublicationEvidenceSchema } from '../transports/publication.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';
import { ReleaseOrchestrationStageSchema } from './orchestration-stage.ts';

const ReleaseOrchestrationTimingSchema = z.object({
  id: ReleaseOrchestrationStageSchema,
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  operations: z.array(SourceGateOperationSchema).optional(),
  /** What each gate of the stage spent: its queue, its work, its admission and its memory peak. */
  gates: z.array(GateMeasurementSchema).optional(),
});

export type ReleaseOrchestrationTiming = z.infer<typeof ReleaseOrchestrationTimingSchema>;

export const ReleasePrewarmEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  sha: GitShaSchema,
  timing: ReleaseOrchestrationTimingSchema.refine((timing) => timing.id === 'prewarm', {
    error: 'prewarm evidence must contain a prewarm timing',
  }),
  provenance: z.object({
    kind: z.literal('github-actions'),
    runId: z.string().min(1),
    runAttempt: z.string().min(1),
    repository: z.string().min(1),
    workflowRef: z.string().min(1),
  }),
});

const MirrorOutcomeSchema = z.object({
  surface: z.literal('github'),
  invocationId: ReleaseInvocationIdSchema.nullable().optional(),
  deploymentId: z.number().int().nullable(),
  watcherRunUrl: z.string().nullable(),
  posted: z.array(
    z.enum(['watcher-dispatched', 'announced', 'launch-signaled', 'completed']),
  ),
  launchSignal: z.enum(['launcher-not-invoked']).nullable().default(null),
  signalObservedAt: UtcInstantSchema.nullable().default(null),
  graceMs: z.number().int().nonnegative().nullable().default(null),
  graceExpiredAt: UtcInstantSchema.nullable().default(null),
  status: z.enum(['posted', 'partial', 'skipped', 'failed']),
  failure: z.string().nullable(),
});

export type MirrorOutcome = z.infer<typeof MirrorOutcomeSchema>;

/** How one fail-open observer of a finished release went. */
const ReleaseObserverOutcomeSchema = z.strictObject({
  status: z.enum(['delivered', 'replayed', 'failed', 'not-declared']),
  detail: z.string().nullable(),
});

export type ReleaseObserverOutcome = z.infer<typeof ReleaseObserverOutcomeSchema>;

const ReleaseCommandResultBaseSchema = z.object({
  schemaVersion: z.literal(4),
  command: z.enum(['deploy', 'no-op', 'rollback']),
  status: z.enum(['succeeded', 'failed', 'rejected', 'no-op']),
  sha: GitShaSchema,
  /** Active serving SHA prior to this run when reported by the engine; `null` for an initial release. */
  previousSha: GitShaSchema.nullable().optional(),
  transport: z.enum(['actions', 'direct', 'local', 'dispatched']),
  runId: z.string().nullable(),
  invocationId: ReleaseInvocationIdSchema.nullable().optional(),
  actor: ActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  observation: ReleaseObservationIdentitySchema.nullable().default(null),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  orchestration: z.array(ReleaseOrchestrationTimingSchema),
  unattributedOrchestration: z.array(
    z.object({
      startedAt: UtcInstantSchema,
      finishedAt: UtcInstantSchema,
      durationMs: z.number().int().nonnegative(),
    }),
  ),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  /* `null` when the release never ran cleanup: a failure before the runner,
   * or a rollback attempt recorded without one. A fabricated all-zero report
   * would be evidence of work that never happened. */
  cleanup: CleanupReportSchema.nullable(),
  rollback: RollbackEvidenceSchema.extend({
    previousSha: GitShaSchema.nullable(),
    currentSha: GitShaSchema.nullable(),
  }).optional(),
  freshVerification: z
    .object({
      sha: GitShaSchema,
      startedAt: UtcInstantSchema,
      finishedAt: UtcInstantSchema,
      durationMs: z.number().int().nonnegative(),
    })
    .nullable(),
  verificationOperations: z.array(ReleaseVerificationOperationSchema),
  activationOperations: z.array(ProcessActivationOperationTimingSchema),
  plan: ComponentReleasePlanSchema.nullable(),
  database: DatabaseMutationEvidenceSchema.nullable().default(null),
  candidate: z
    .object({
      digest: Sha256HexSchema,
      reused: z.boolean(),
      sealReused: z.boolean().nullable().default(null),
    })
    .nullable(),
  processActions: ReleaseProcessActionMapSchema,
  processDecisions: ReleaseProcessDecisionMapSchema,
  processActivation: ProcessActivationEvidenceSchema.nullable().default(null),
  runtimePublication: RuntimePublicationEvidenceSchema.optional(),
  recovery: z
    .enum(['not-needed', 'rolled-back', 'manual-required', 'unavailable'])
    .nullable()
    .optional(),
  attemptId: z.uuid().nullable().optional(),
  recoverySteps: z.array(z.string().min(1)).optional(),
  /** Why `recovery` is `manual-required`, from a closed list; `recoverySteps` is the prose. */
  recoveryReasons: z.array(RecordedRecoveryReasonSchema).optional(),
  releaseIntent: ReleaseIntentEvidenceSchema.default({ status: 'not-provided' }),
  serviceAvailability: ReleaseAvailabilityEvidenceSchema,
  publication: PublicationEvidenceSchema.nullable(),
  probes: z.record(z.string(), z.enum(['passed', 'optional-disabled'])),
  reportPaths: z.array(z.string()),
  failure: z
    .object({
      kind: z.string().min(1),
      stage: ReleaseStageSchema.nullable(),
      detail: z.string().min(1),
      /** The engine's own words for the refusal, when the node reported one. */
      engineDetail: z.string().min(1).optional(),
      /** Bounded tails of failed role logs captured immediately at failure time. */
      failedRoleLogs: z.array(FailedRoleLogTailSchema).optional(),
    })
    .nullable(),
  /** Operator evidence is usable only for this exact invocation and source. */
  launch: z
    .strictObject({
      invocationId: ReleaseInvocationIdSchema,
      sha: GitShaSchema,
      state: z.enum(['launcher-not-invoked', 'ambiguous']),
    })
    .optional(),
  /*
   * What the release did, as the transition an application reads, and how its
   * two fail-open observers went: the declared delivery into the node's state
   * and the project's hook. Absent where no operator concluded the release.
   */
  transition: ReleaseTransitionSchema.nullable().optional(),
  observers: z
    .strictObject({
      transition: ReleaseObserverOutcomeSchema,
      hook: ReleaseObserverOutcomeSchema,
    })
    .optional(),
  /*
   * How this release's outcome reached its deployment's release journal, for a release the node
   * never saw — one refused before its launcher was invoked. `delivered`/`replayed` carry the
   * journal cursor; `failed` names why, and the outcome waits in the checkout for the next release;
   * `not-declared` is a deployment without observation or a transport that never reaches the node.
   * Absent for every other release: the node records those itself.
   */
  journalRecord: ReleaseObserverOutcomeSchema.optional(),
  /*
   * The release's own verdict against its hard budget. `null` when nothing was
   * released, so a no-op is never reported as a fast release.
   */
  slo: z
    .object({
      budget: z.enum(['selective', 'full']),
      profile: z
        .enum([
          'warm-cached-release',
          'cold-prepare-build',
          'prepared-activation',
          'mixed',
        ])
        .default('warm-cached-release'),
      transport: z.enum(['actions', 'direct', 'local', 'dispatched']).default('direct'),
      limitMs: z.number().int().positive(),
      durationMs: z.number().int().nonnegative(),
      breached: z.boolean(),
      /*
       * A breach whose whole excess is the one-off cost of a cold prepare
       * (the install ran instead of a cache restore, and the release minus
       * that stage fits the budget). The breach stays a breach — this names
       * why, so a suite upgrade does not read as a performance regression.
       *
       * Never granted to `cache-not-worth-publishing`: the excuse is for a
       * cost paid once, and that reason names a cost paid every time.
       */
      explainedByColdPrepare: z.boolean().default(false),
      /**
       * The project's own data work inside a maintenance window — its backup, the proof that the
       * backup restores, the migrations — measured and added to the budget: it grows with the
       * database, not with the engine. The engine's own time in the window stays in the verdict.
       */
      maintenanceDataMs: z.number().int().nonnegative().optional(),
      /**
       * Why the install ran, when it ran — one word for two unlike facts.
       *
       * `cold-prepare-build` was reached by a boolean, so a node whose cache
       * cannot be published read exactly like a node seeing a new lockfile for
       * the first time: permanently on the loose budget, never held to the warm
       * one, and indistinguishable from a genuine one-off. Measured on a
       * production node where every release for weeks was judged against 420s
       * because publishing the cache cost more than the install it saved.
       */
      coldPrepareReason: z
        .enum([
          'no-cache-for-this-key',
          'cache-not-worth-publishing',
          'preparation-too-cheap-to-cache',
        ])
        .nullable()
        .default(null),
      breachReason: z
        .enum(['performance-regression', 'cold-path-over-budget'])
        .nullable()
        .default(null),
    })
    .nullable(),
  /*
   * The mirror's own receipt: whether this release's GitHub reflection was
   * posted. Fail-open data, never a verdict — defaulted so results written
   * before the mirror existed still parse.
   */
  mirror: MirrorOutcomeSchema.nullable().default(null),
  /*
   * Snapshot provenance: the branch HEAD a dirty-tree snapshot was taken
   * over. `null` for a committed release — defaulted so results written
   * before snapshot deploys existed still parse.
   */
  snapshot: z
    .object({
      baseSha: GitShaSchema,
      /* Added in 0.12.3; historical terminal results omit it. */
      parentSha: GitShaSchema.optional(),
      branch: z.string().min(1),
    })
    .nullable()
    .default(null),
  /*
   * Paths where this release differs from what production was serving when it
   * started. Reported, never judged — a return from a hot snapshot replaces
   * bytes that were never committed, and no comparison can tell a deliberate
   * replacement from an accidental revert. Defaulted so earlier results parse.
   */
  replacedPaths: z.array(z.string().min(1)).default([]),
  /*
   * Why production could not publish the observational invocation index, when
   * it could not. The watcher reports `observation-failed` in that case, and
   * without this the operator would be debugging a release that was fine.
   */
  invocationIndexFailure: InvocationIndexFailureSchema.default(null),
  observationFailure: ObservationFailureSchema.default(null),
  /* Outcome of mirroring the release into the declared working clone. */
  workspace: WorkspaceSyncOutcomeSchema.nullable().default(null),
  /* The release's most expensive commands, measured from the stage log. */
  slowestCommands: SlowestCommandsSchema,
  prepareCache: PrepareCacheEvidenceSchema.nullable().default(null),
  buildCaches: BuildCacheEvidenceSchema,
});

export const ReleaseCommandResultSchema = ReleaseCommandResultBaseSchema.superRefine(
  (result, context) => {
    if (
      result.rollback &&
      (result.command !== 'rollback' ||
        (result.status === 'succeeded') !==
          (result.rollback.verification.status === 'verified') ||
        (result.rollback.verification.status === 'verified' &&
          (result.rollback.currentSha !== result.sha ||
            result.rollback.verification.report.sha !== result.sha ||
            result.freshVerification?.sha !== result.sha)))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['rollback'],
        message: 'rollback result does not match its verification',
      });
    }
    if (result.status !== 'succeeded' || !result.plannedStages) return;
    if (
      result.plannedStages.length !== result.stages.length ||
      result.stages.some((stage, index) => result.plannedStages?.[index] !== stage.id)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['plannedStages'],
        message: 'successful release plannedStages must match completed stages exactly',
      });
    }
  },
);

export type ReleaseCommandResult = z.infer<typeof ReleaseCommandResultSchema>;
