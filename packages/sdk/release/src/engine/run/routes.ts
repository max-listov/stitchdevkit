import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { describeAttemptFailure } from '../attempt.ts';
import { prepareHostRequirements, runHostRequirements } from '../candidate.ts';
import { operatorLine } from '../command-output.ts';
import { planDatabaseTransition } from '../database-transition.ts';
import { pathExists } from '../layout.ts';
import { refuseUnsafeIncomingMigrations } from '../migration-safety.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { databaseInspectionContextFor } from '../release-binding.ts';
import { activateRelease } from '../stages/activate.ts';
import { preflightRelease } from '../stages/preflight.ts';
import { assertReleaseSourceForwardness } from '../stages/sync.ts';
import { verifyRelease } from '../stages/verify.ts';
import {
  activateAndVerify,
  publishRuntimeManifest,
  recordServingDigest,
} from './activation-stages.ts';
import {
  preflightHostAndRuntime,
  sealAndVerifyCandidate,
  sealRehearsedCandidate,
  validateRehearsedCandidate,
} from './candidate-stages.ts';
import type { ReleaseRunContext } from './context.ts';
import {
  adoptDatabaseTransition,
  databaseGateStage,
  migrateStage,
  seedStage,
  startAvailabilityObserver,
} from './database-stages.ts';
import {
  prepareImmutableRelease,
  prepareSourcesMutateBuild,
  prewarmSources,
} from './prepare-stage.ts';
import { runRuntimeStage } from './runtime-admission.ts';
import { runStage } from './stage-runner.ts';
import { settleSwitchBootstrap } from './switch-bootstrap.ts';

/** A command that runs the release stages; `verify` is answered before a run is opened. */
type RoutedCommand = Exclude<ReleaseOptions['command'], 'verify'>;

type Route = (context: ReleaseRunContext) => Promise<void>;

const LINEAGE_LABEL = 'Validate synchronized source lineage';

/**
 * The `sync` stage: the release must move forward from what the node already holds.
 * `incomingMigrations` also refuses a migration history a rollback could not survive.
 */
function validateSourceLineage(
  context: ReleaseRunContext,
  incomingMigrations: boolean,
): Promise<void> {
  const { options, layout } = context;
  return runStage(context, 'sync', LINEAGE_LABEL, async () => {
    await assertReleaseSourceForwardness(options);
    if (!incomingMigrations) return;
    await refuseUnsafeIncomingMigrations({
      database: options.project.database,
      databaseImpact: options.plan?.databaseImpact,
      repositoryRoot: layout.repositoryRoot,
      sha: options.sha,
      previousSha: context.historyBaseSha,
    });
  });
}

/** The `preflight` stage of a route that checks host requirements before the runtime, one after the other. */
async function preflightInSequence(
  context: ReleaseRunContext,
): Promise<Awaited<ReturnType<typeof preflightRelease>>> {
  const { options } = context;
  const preflight = await runRuntimeStage(
    context,
    'preflight',
    'Runtime preflight',
    async (privateEnvironment) => {
      await prepareHostRequirements(options, privateEnvironment);
      await runHostRequirements(options, privateEnvironment);
      return preflightRelease(options, privateEnvironment);
    },
  );
  if (!context.sealedDatabaseTransition)
    adoptDatabaseTransition(context, preflight.databaseTransition);
  return preflight;
}

/**
 * Refusals that belong to the command and the project, decided before any stage runs.
 *
 * The rehearse/deploy split seals a candidate before database or content mutations, so a
 * project that orders them before the build can only use `auto`.
 */
function assertRouteAllowed(context: ReleaseRunContext): void {
  const { options, previousSha, admission } = context;
  if (admission.source.status === 'failed') throw admission.source.cause;
  if (
    (options.command === 'rehearse' || options.command === 'deploy') &&
    context.mutationBeforeBuild
  ) {
    throw new Error(
      `The rehearse/deploy split cannot honour ${context.migrateBeforeBuild ? 'migrate-before-build' : 'content-before-build'} ordering: ` +
        'a rehearsed candidate is built before database/content mutations run; use auto',
    );
  }
  if (options.command === 'bootstrap' && previousSha) {
    throw new Error(
      `Bootstrap requires empty production; active release is ${previousSha}`,
    );
  }
  if (options.command === 'deploy' && !previousSha) {
    throw new Error('Deploy requires an active release; use bootstrap for first rollout');
  }
}

/** Source lineage and candidate sources, nothing activated: warms the caches a later release reuses. */
const runPrewarm: Route = async (context) => {
  await runStage(context, 'sync', LINEAGE_LABEL, () =>
    assertReleaseSourceForwardness(context.options),
  );
  await prewarmSources(context);
};

/**
 * What the probes of a rolled-back release need on the host, brought back once it serves.
 *
 * A rollback is the urgent route, so nothing is asked of the host before the switch and a
 * preparation that fails does not undo it: the verification that follows says what the host
 * still cannot do.
 */
async function prepareRolledBackRuntime(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<void> {
  try {
    await prepareHostRequirements(options, privateEnvironment);
  } catch (error) {
    operatorLine(
      `→ the rolled-back release serves; a host capability its probes use could not be prepared: ${describeAttemptFailure(error)}`,
    );
  }
}

/** Reactivates a retained release; the database is not reversed and its compatibility is the consumer's probes to prove. */
const runRollback: Route = async (context) => {
  const { options } = context;
  operatorLine(
    '→ code rollback does not reverse or validate database migrations; consumer readiness probes must prove runtime compatibility',
  );
  await startAvailabilityObserver(context, context.availability.targetBindingStrategy);
  context.processActivation = await runRuntimeStage(
    context,
    'activate',
    'Activate retained release',
    (privateEnvironment) =>
      activateRelease(options, privateEnvironment, {
        activation: context.activationAttempt,
        onEvidence: (evidence) => {
          context.processActivation = evidence;
        },
      }),
  );
  const processActivation = context.processActivation;
  await runRuntimeStage(
    context,
    'verify',
    'Verify rolled-back runtime',
    async (privateEnvironment) => {
      await prepareRolledBackRuntime(options, privateEnvironment);
      await verifyRelease(options, privateEnvironment, {
        activation: context.activationAttempt,
        databaseMode: 'not-checked',
        processActivation,
      });
      await publishRuntimeManifest(context);
    },
  );
  const observer = context.availabilityObserver;
  if (observer) {
    context.availability = await observer.stop(true);
    context.availabilityObserver = null;
  }
};

/**
 * The boundary a retained candidate is judged against, or nothing when no candidate is retained.
 *
 * It is computed before the preparation that could still replace the candidate, so asking early
 * costs one extra evaluation and turns a refusal into a repair. A host requirement may run a
 * program from the candidate's own dependencies, so there is a boundary to ask about only where
 * the sealed candidate still stands, with its receipt, its root and its metadata, which is the
 * one state the preparation compares the boundary in; a candidate prepared now is judged after
 * it exists.
 */
async function retainedCandidateBoundary(
  context: ReleaseRunContext,
  privateEnvironment: PrivateRuntimeEnvironment,
): ReturnType<NonNullable<Parameters<typeof prepareImmutableRelease>[2]>> {
  const { options, layout } = context;
  if (
    !(await pathExists(layout.rehearsalReceiptPath)) ||
    !(await pathExists(layout.releaseRoot)) ||
    !(await pathExists(layout.metadataPath))
  )
    return undefined;
  const boundaryTransition = await planDatabaseTransition(
    options,
    databaseInspectionContextFor(options, privateEnvironment),
  );
  await prepareHostRequirements(options, privateEnvironment);
  return {
    migrationFingerprint: boundaryTransition?.pendingFingerprint ?? null,
    databaseTransition: boundaryTransition,
    requirements: await runHostRequirements(options, privateEnvironment),
  };
}

/** Prepares and seals a candidate for a later `deploy`, activating nothing. */
const runRehearse: Route = async (context) => {
  await validateSourceLineage(context, true);
  await prepareImmutableRelease(
    context,
    'Prepare immutable release',
    (privateEnvironment) => retainedCandidateBoundary(context, privateEnvironment),
  );
  const [requirements, preflight] = await preflightHostAndRuntime(
    context,
    'Host and runtime rehearsal',
  );
  await sealRehearsedCandidate(context, requirements, preflight);
};

/** Activates the candidate a rehearsal sealed, after the database stages. */
const runDeploy: Route = async (context) => {
  await validateRehearsedCandidate(context);
  await migrateStage(context);
  await databaseGateStage(context);
  const activation = await activateAndVerify(context, false);
  recordServingDigest(context, activation);
};

/** The whole release in one run: prepare, seal, database stages, activation and verification. */
const runAuto: Route = async (context) => {
  await validateSourceLineage(context, true);
  if (context.mutationBeforeBuild)
    await prepareSourcesMutateBuild(context, context.seedRouted);
  else await prepareImmutableRelease(context, 'Prepare and check immutable release');
  const [requirements, preflight] = await preflightHostAndRuntime(
    context,
    'Host and runtime preflight',
  );
  await sealAndVerifyCandidate(context, requirements, preflight);
  if (!context.mutationBeforeBuild) {
    await migrateStage(context);
    if (context.seedRouted) await seedStage(context);
    await databaseGateStage(context);
  }
  await settleSwitchBootstrap(context);
  await startAvailabilityObserver(context, context.availability.targetBindingStrategy);
  const activation = await activateAndVerify(context, false);
  recordServingDigest(context, activation);
};

/** The first release of an empty production; database mutations follow the sealed plan. */
const runBootstrap: Route = async (context) => {
  await runStage(context, 'sync', LINEAGE_LABEL, () =>
    assertReleaseSourceForwardness(context.options),
  );
  if (context.mutationBeforeBuild) {
    await prepareSourcesMutateBuild(context, context.seedRouted);
    await preflightInSequence(context);
  } else {
    await prepareImmutableRelease(context, 'Prepare immutable release');
    await preflightInSequence(context);
    await migrateStage(context);
    if (context.seedRouted) await seedStage(context);
    await databaseGateStage(context);
  }
  await activateAndVerify(context, true);
};

/** One route per command that runs release stages; a command added to the options needs its route here. */
export const ROUTES: Record<RoutedCommand, Route> = {
  prewarm: runPrewarm,
  rollback: runRollback,
  rehearse: runRehearse,
  deploy: runDeploy,
  auto: runAuto,
  bootstrap: runBootstrap,
};

/** Runs the route of the command the run opened for, after the refusals that precede every stage. */
export async function runRoute(context: ReleaseRunContext): Promise<void> {
  assertRouteAllowed(context);
  const { command } = context.options;
  if (command === 'verify')
    throw new Error('verify is answered before a release run opens');
  await ROUTES[command](context);
}
