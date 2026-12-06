import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../../../../src/node-target-root.ts';
import type { ReleaseAttemptNumber } from '../../../../src/release-actor.ts';
import type { ReleaseAvailabilityEvidence } from '../../../../src/release-availability.ts';
import type { ReleaseMigrationsAudit } from '../../../../src/release-observability.ts';
import {
  openRunProgress,
  type RunProgressSession,
} from '../../../../src/run-progress.ts';
import {
  parseRunProgressEnvironment,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
} from '../../../../src/run-progress-contract.ts';
import { isHostRunProgressRoot } from '../../../../src/run-progress-store.ts';
import { partitionReleaseGates } from '../../contract/commands.ts';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../../contract/observation.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import {
  type ReleaseActivationAttempt,
  ReleaseActivationAttemptSchema,
} from '../../managed-application/application-activation-attempt.ts';
import { readNodeRunPolicy, resolveNodeQueueState } from '../../node/run-policy.ts';
import type { ProcessActivationEvidence } from '../../process/process-activation.ts';
import type { ReleaseAvailabilityObserver } from '../../release/availability.ts';
import type { ReleaseLogArtifactEvidence } from '../../release/log-artifact-contract.ts';
import { readPublishedRuntimeManifestSha } from '../../runtime/manifest-registry.ts';
import type { RuntimePublicationEvidence } from '../../runtime/publication-evidence.ts';
import type { CleanupReport } from '../cleanup-schema.ts';
import type { ActiveReleaseControl } from '../control.ts';
import type {
  ContentMutationEvidence,
  ContentMutationProgressEvidence,
  DatabaseMutationEvidence,
  DatabaseTransitionPlan,
} from '../database-evidence-schema.ts';
import type { ArtifactOperationEvidence } from '../evidence-schema.ts';
import type { GateCacheOutcome } from '../gate-cache.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  type ReleaseLayout,
} from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { ReleaseAttempt } from '../outcome-schema.ts';
import { resolveReleasePlannedStages } from '../planned-stages.ts';
import type { PrepareCacheEvidence } from '../prepare-cache-evidence.ts';
import type { ReleaseRecoveryReason } from '../recovery-reason.ts';
import { admitRelease, type ReleaseAdmission } from '../release-admission.ts';
import type { ReusedOutputBindingMap } from '../reused-output.ts';
import type {
  ReleaseGateEvidence,
  ReleaseStage,
  ReleaseStageTiming,
  WorkspaceSyncOutcome,
} from '../schema-core.ts';
import type { StageLog } from '../stage-log.ts';
import type { PrepareOperation } from '../stages/prepare-types.ts';
import { resolveNextDeployAttemptNumber } from './attempt-number.ts';
import { openRunRecords } from './stage-runner.ts';

/** Why a release is in the state `manual-required`, or none. */
type ReleaseRecovery = 'not-needed' | 'rolled-back' | 'manual-required' | 'unavailable';

/** A failure to write one of the journals beside the attempt; the attempt carries it forward. */
interface RecordedFailure {
  detail: string;
  observedAt: string;
}

/**
 * Everything one release invocation knows, from admission to the terminal attempt.
 *
 * The invocation is a sequence of stages that each read several facts the earlier stages
 * learned and write a few of their own, and the attempt record written at every transition
 * must say all of them at once. A stage therefore takes the context instead of a long
 * parameter list. Fields before "Learned during the run" are fixed when the run opens; the
 * rest are written by the stage named in its comment and read by the attempt, the receipt
 * and the failure classifier.
 */
export interface ReleaseRunContext {
  readonly admission: ReleaseAdmission;
  /** The options the run executes with: the admitted ones, never the caller's input. */
  readonly options: ReleaseOptions;
  readonly layout: ReleaseLayout;
  readonly observation: ReleaseObservationIdentity | null;
  readonly startedAt: string;
  readonly attemptId: string;
  readonly attemptNumber: ReleaseAttemptNumber | undefined;
  readonly activationAttempt: ReleaseActivationAttempt;
  /** The release serving when the run opened. */
  readonly previousSha: string | null;
  /**
   * The registry's own prior state, read once before the release touches anything.
   * `previousSha` answers "what is serving"; this answers "what was last recorded as
   * serving", and after a failed verification those are two different releases forever.
   */
  readonly publishedManifestSha: string | null;
  /** The commit an incoming migration history is compared against. */
  readonly historyBaseSha: string | null;
  /**
   * Whether the migrate stage precedes candidate builds. Declared by the project because its
   * builds read the database; irrelevant when the sealed plan proves no database impact.
   */
  readonly migrateBeforeBuild: boolean;
  readonly contentSelected: boolean;
  readonly mutationBeforeBuild: boolean;
  readonly databaseGates: readonly string[];
  /** Whether the seed stage is on this route; the database decides inside it. */
  readonly seedRouted: boolean;
  readonly plannedStages: ReleaseStage[];
  readonly runProgress: RunProgressSession | null;
  /** Progress environment passed to candidate gate executions so test/isolated releases never inherit host progress. */
  readonly gateProgressEnvironment: Readonly<Record<string, string>>;
  readonly stageLog: StageLog | null;
  readonly stageLogFailureReason: 'redaction-source-unavailable';
  readonly failures: unknown[];
  readonly recoverySteps: string[];
  /** Why `recovery` is `manual-required`, in the order the run gave up; empty otherwise. */
  readonly recoveryReasons: ReleaseRecoveryReason[];
  readonly databaseEvidence: DatabaseMutationEvidence;
  readonly stageTimings: ReleaseStageTiming[];
  readonly logArtifacts: ReleaseLogArtifactEvidence[];
  /** The stage in progress, which the attempt reports. */
  readonly progress: { activeStage: ReleaseStage };

  /** Learned during the run. */
  activeControl: ActiveReleaseControl;
  stageNumber: number;
  failedStage: ReleaseStage | null;
  availability: ReleaseAvailabilityEvidence;
  availabilityObserver: ReleaseAvailabilityObserver | null;
  recovery: ReleaseRecovery;
  databaseChanged: boolean;
  /**
   * The private runtime file as the run's first runtime stage read it (`runRuntimeStage`), and
   * `null` before that: every runtime stage receives this value and none reads the file again.
   */
  privateEnvironment: PrivateRuntimeEnvironment | null;
  /** The transition the sealed candidate carries; a later stage may only repeat it. */
  sealedDatabaseTransition: DatabaseTransitionPlan | null;
  contentEvidence: ContentMutationEvidence | null;
  contentProgress: ContentMutationProgressEvidence | null;
  contentMutationApplied: boolean;
  candidateDigest: string | null;
  candidateOutputTrees: Record<string, string> | null;
  verifiedReusedOutputBindings: ReusedOutputBindingMap | undefined;
  servingDigest: string | null;
  candidateReused: boolean;
  candidateSealReused: boolean | null;
  processActivation: ProcessActivationEvidence | undefined;
  runtimePublication: RuntimePublicationEvidence;
  artifactOperations: ArtifactOperationEvidence[];
  gateEvidence: ReleaseGateEvidence | null;
  gateCacheHits: GateCacheOutcome[];
  buildCacheHits: Array<{ id: string; hit: boolean }>;
  buildInputFingerprints: Record<string, string>;
  coldPrepare: boolean | null;
  prepareCacheEvidence: PrepareCacheEvidence | null;
  prepareOperations: readonly PrepareOperation[];
  cleanupReport: CleanupReport | null;
  workspaceOutcome: WorkspaceSyncOutcome | null;
  freshVerification: {
    sha: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
  } | null;
  /**
   * Carried forward rather than only logged: a failure here is invisible in the one situation
   * it explains, because the watcher finds no pointer and says `observation-failed`. Every
   * state transition writes the attempt again, so a failure at `running` reaches the terminal
   * attempt and the receipt.
   */
  invocationIndexFailure: RecordedFailure | null;
  observationFailure: RecordedFailure | null;
  /** Successful discovery belongs to this invocation, not each journal transition. */
  observationSourceRegistered: boolean;
  lifecycleNotification: ReleaseAttempt['lifecycleNotification'];
}

/** The seed of the database evidence: what the plan says before any database stage ran. */
function initialDatabaseEvidence(options: ReleaseOptions): DatabaseMutationEvidence {
  const skipped = options.plan?.databaseImpact === false;
  const migrations: ReleaseMigrationsAudit =
    options.command === 'rollback'
      ? { status: 'not-applicable', reason: 'rollback' }
      : !options.project.database
        ? { status: 'not-applicable', reason: 'no-database-configured' }
        : skipped
          ? { status: 'not-applicable', reason: 'no-database-impact' }
          : { status: 'not-measured', reason: 'stage-not-entered' };
  return {
    mode: skipped ? 'skipped-no-impact' : 'executed',
    strategy: skipped ? 'online' : 'legacy',
    ordering: options.project.database?.ordering ?? 'build-before-migrate',
    stageEntered: false,
    pendingDetected: false,
    pendingFingerprint: null,
    migrationsApplied: false,
    restorePoint: null,
    safety: null,
    maintenance: null,
    transition: null,
    seedExecuted: false,
    mutationPossible: false,
    migrations,
  };
}

/** The stages this route will run, decided once before the first stage starts. */
function planRoute(options: ReleaseOptions, previousSha: string | null) {
  const databaseGates = partitionReleaseGates(options.project, options.plan).database;
  const migrateBeforeBuild =
    options.project.database?.ordering === 'migrate-before-build' &&
    (options.plan?.databaseImpact !== false || databaseGates.length > 0);
  const contentSelected = (options.plan?.contentActions?.length ?? 0) > 0;
  const mutationBeforeBuild = migrateBeforeBuild || contentSelected;
  const plannedStages = resolveReleasePlannedStages({
    command: options.command,
    hasActiveRelease: previousSha !== null,
    mutationBeforeBuild,
    contentSelected,
    databaseImpact: options.plan?.databaseImpact !== false,
    databaseGatesSelected: databaseGates.length > 0,
    seedInspectionDeclared: Boolean(options.project.database?.inspectSeed),
  });
  return {
    databaseGates,
    migrateBeforeBuild,
    contentSelected,
    mutationBeforeBuild,
    seedRouted: plannedStages.includes('seed'),
    plannedStages,
  };
}

const DISABLED_PROGRESS_ENV: Readonly<Record<string, string>> = Object.freeze({
  [RUN_PROGRESS_ENVIRONMENT]: RUN_PROGRESS_DISABLED,
});

/**
 * Determine whether a release invocation targets an isolated fixture/test node rather than the
 * host's ambient node state. Used both by `openReleaseRunProgress` and by direct `prepareRelease`
 * callers so fixture runs never leak into the host `run-progress/` directory.
 */
export async function resolveReleaseProgressIsolation(
  options: ReleaseOptions,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<
  | { mode: 'disabled' }
  | { mode: 'isolated-node'; stateRoot: string }
  | { mode: 'ambient' }
> {
  if (environment[RUN_PROGRESS_ENVIRONMENT] === RUN_PROGRESS_DISABLED) {
    return { mode: 'disabled' };
  }
  const refuseRealHost = environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1';
  const hasSyntheticNodeRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined &&
    path.resolve(environment[NODE_ROOT_ENVIRONMENT]) !== '/';
  const installed = hostAppsPlatformPaths({});

  if (options.nodeProfileFile !== undefined) {
    // tolerates: an unreadable profile isolates progress rather than inheriting ambient host state.
    const profile = await readHostAppsProfile({
      profileFile: options.nodeProfileFile,
    }).catch(() => null);
    if (profile === null || profile.environment === 'test') {
      return { mode: 'disabled' };
    }
    const isInstalledProfile =
      path.resolve(profile.stateRoot) === installed.stateRoot &&
      path.resolve(options.nodeProfileFile) === installed.profileFile;
    if (!isInstalledProfile) {
      // tolerates: an unreadable node policy leaves the isolated release without host progress.
      const queueState = await resolveNodeQueueState(options.nodeProfileFile).catch(
        () => null,
      );
      if (queueState !== null) {
        return {
          mode: 'isolated-node',
          stateRoot: queueState.stateRoot,
        };
      }
      return { mode: 'disabled' };
    }
    if (refuseRealHost) return { mode: 'disabled' };
    return { mode: 'ambient' };
  }

  if (refuseRealHost) {
    if (!hasSyntheticNodeRoot) return { mode: 'disabled' };
    const inherited = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
    if (inherited !== null && (await isHostRunProgressRoot(inherited.root))) {
      return { mode: 'disabled' };
    }
  }
  if (
    options.nodeObservationStateRoot !== undefined &&
    path.resolve(options.nodeObservationStateRoot) !== installed.observationStateRoot
  ) {
    return { mode: 'disabled' };
  }
  if (
    options.nodeStateRoot !== undefined &&
    path.resolve(options.nodeStateRoot) !== installed.stateRoot
  ) {
    return { mode: 'disabled' };
  }
  return { mode: 'ambient' };
}

/** Open node-level progress only for real node runs or isolated nodes with their own policy. */
async function openReleaseRunProgress(
  options: ReleaseOptions,
  plannedStages: readonly ReleaseStage[],
): Promise<{
  runProgress: RunProgressSession | null;
  gateProgressEnvironment: Readonly<Record<string, string>>;
}> {
  const steps = plannedStages.map((stage, index) => ({ name: stage, wave: index + 1 }));
  const base: {
    kind: 'release';
    label: string;
    project: string;
    steps: Array<{ name: string; wave: number }>;
  } = {
    kind: 'release',
    label: `release-${options.command}`,
    project: options.project.id,
    steps,
  };
  const isolation = await resolveReleaseProgressIsolation(options, Bun.env);
  if (isolation.mode === 'disabled') {
    return { runProgress: null, gateProgressEnvironment: DISABLED_PROGRESS_ENV };
  }
  if (isolation.mode === 'isolated-node') {
    const session = await openRunProgress({
      ...base,
      progressRoot: path.join(isolation.stateRoot, 'run-progress'),
      visibility: 'group',
      environment: {},
    });
    return {
      runProgress: session,
      gateProgressEnvironment:
        session.id !== null ? session.childEnvironment() : DISABLED_PROGRESS_ENV,
    };
  }
  if (Bun.env[RUN_PROGRESS_ENVIRONMENT]) {
    const session = await openRunProgress({ ...base, environment: Bun.env });
    return {
      runProgress: session,
      gateProgressEnvironment: session.id !== null ? session.childEnvironment() : {},
    };
  }
  if (options.nodeProfileFile !== undefined) {
    // tolerates: an unreadable node policy does not prevent the release from running without node progress.
    const policy = await readNodeRunPolicy(options.nodeProfileFile).catch(() => null);
    if (policy !== null) {
      const session = await openRunProgress({
        ...base,
        progressRoot: path.join(
          policy.policy.admissionRoot ?? policy.stateRoot,
          'run-progress',
        ),
        visibility: 'group',
        environment: Bun.env,
      });
      return {
        runProgress: session,
        gateProgressEnvironment: session.id !== null ? session.childEnvironment() : {},
      };
    }
  }
  if (options.nodeObservationStateRoot !== undefined) {
    const session = await openRunProgress({ ...base, environment: Bun.env });
    return {
      runProgress: session,
      gateProgressEnvironment: session.id !== null ? session.childEnvironment() : {},
    };
  }
  return { runProgress: null, gateProgressEnvironment: {} };
}

/**
 * Opens everything an admitted release's attempt, its stage log and its cancellation
 * control need before the first stage.
 *
 * Nothing here mutates the node beyond the run's own records: the attempt directory, the
 * stage log and the active-release control that lets another process cancel this run.
 */
export async function openReleaseRun(
  input: ReleaseOptions,
  afterAdmission?: (options: ReleaseOptions) => Promise<void>,
): Promise<ReleaseRunContext> {
  const admission = await admitRelease(input);
  if (admission.source.status === 'ready') await afterAdmission?.(admission.options);
  const options = admission.options;
  const layout = createReleaseLayout(options);
  const startedAt = new Date().toISOString();
  const attemptId = randomUUID();
  const previousSha = await getActiveReleaseSha(layout);
  const publishedManifestSha = await readPublishedRuntimeManifestSha({
    layout,
    project: options.project,
  });
  const route = planRoute(options, previousSha);
  const progress: { activeStage: ReleaseStage } = {
    activeStage: options.command === 'rollback' ? 'activate' : 'sync',
  };
  const records = await openRunRecords({
    options,
    layout,
    attemptId,
    startedAt,
    progress,
  });
  const attemptNumber =
    options.command === 'auto' ||
    options.command === 'deploy' ||
    options.command === 'rollback'
      ? await resolveNextDeployAttemptNumber({
          runtimeRoot: layout.runtimeRoot,
          operation: options.command === 'rollback' ? 'rollback' : 'deploy',
          currentInvocationId: options.invocationId,
        })
      : undefined;
  const { runProgress, gateProgressEnvironment } = await openReleaseRunProgress(
    options,
    route.plannedStages,
  );
  return {
    admission,
    options,
    layout,
    observation: resolveReleaseObservationIdentity(options.project),
    startedAt,
    attemptId,
    attemptNumber,
    activationAttempt: ReleaseActivationAttemptSchema.parse({
      invocationId: options.invocationId ?? null,
      attemptId,
      activationId: randomUUID(),
      sha: options.sha,
      purpose: options.command === 'rollback' ? 'rollback' : 'activation',
    }),
    previousSha,
    publishedManifestSha,
    historyBaseSha: options.lineageAnchor ?? previousSha,
    ...route,
    runProgress,
    gateProgressEnvironment,
    stageLog: records.stageLog,
    stageLogFailureReason: records.stageLogFailureReason,
    failures: [],
    recoverySteps: [],
    recoveryReasons: [],
    databaseEvidence: initialDatabaseEvidence(options),
    stageTimings: [],
    logArtifacts: [],
    progress,
    activeControl: records.activeControl,
    stageNumber: 0,
    failedStage: null,
    availability: {
      status: 'not-measured',
      targetBindingStrategy: options.project.processActivation.targetBindingStrategy,
      interruptionMs: null,
    },
    availabilityObserver: null,
    recovery: 'not-needed',
    databaseChanged: false,
    privateEnvironment: null,
    sealedDatabaseTransition: null,
    contentEvidence: null,
    contentProgress: null,
    contentMutationApplied: false,
    candidateDigest: null,
    candidateOutputTrees: null,
    verifiedReusedOutputBindings: undefined,
    servingDigest: null,
    candidateReused: false,
    candidateSealReused: null,
    processActivation: undefined,
    runtimePublication: {
      status: 'not-attempted',
      targetSha: options.sha,
      observedSha: publishedManifestSha,
      observedAt: new Date().toISOString(),
    },
    artifactOperations: [],
    gateEvidence: null,
    gateCacheHits: [],
    buildCacheHits: [],
    buildInputFingerprints: {},
    coldPrepare: null,
    prepareCacheEvidence: null,
    prepareOperations: [],
    cleanupReport: null,
    workspaceOutcome: null,
    freshVerification: null,
    invocationIndexFailure: null,
    observationFailure: null,
    observationSourceRegistered: false,
    lifecycleNotification: { delivery: 'not-configured', detail: null },
  };
}
