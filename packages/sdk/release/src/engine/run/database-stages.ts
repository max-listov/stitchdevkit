import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { runReleaseGateBatches } from '../../plan/gate-execution.ts';
import { ReleaseAvailabilityObserver } from '../../release/availability.ts';
import { withStateLinksAt } from '../candidate-state.ts';
import type {
  DatabaseMaintenanceEvidence,
  DatabaseTransitionPlan,
} from '../database-evidence-schema.ts';
import { requireManualDatabaseRecovery } from '../database-maintenance.ts';
import { planDatabaseTransition } from '../database-transition.ts';
import { recordDatabaseGates } from '../metadata.ts';
import type { ReleaseRecoveryReason } from '../recovery-reason.ts';
import {
  candidateGateStateRoot,
  databaseGateHandoffEnvironmentFor,
  databaseInspectionContextFor,
  gateEnvironmentFor,
} from '../release-binding.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { mutateReleaseContent, readContentMutationProgress } from '../stages/content.ts';
import { migrateRelease } from '../stages/migrate.ts';
import { seedInitialRelease } from '../stages/seed.ts';
import type { ReleaseRunContext } from './context.ts';
import { runRuntimeStage } from './runtime-admission.ts';
import { runStage } from './stage-runner.ts';

/**
 * Hand a person the next move, not the name of the state they are in.
 *
 * `manual-required` says the engine stopped deciding; it says nothing about what to decide.
 * Every place that gives up says why and what follows, and a step already named is not
 * repeated.
 */
export function requireManualRecovery(
  context: ReleaseRunContext,
  reason: ReleaseRecoveryReason,
  ...steps: string[]
): void {
  context.recovery = 'manual-required';
  if (!context.recoveryReasons.includes(reason)) context.recoveryReasons.push(reason);
  for (const step of steps) {
    if (!context.recoverySteps.includes(step)) context.recoverySteps.push(step);
  }
}

const MAINTENANCE_EXITED_STEP =
  'Maintenance exited, but release verification or publication failed. Keep the active generation, repair the recorded cause and run verify; do not repeat or roll back the database mutation.';
const MAINTENANCE_LEFT_STEP =
  'The database was left in maintenance after a mutation. Inspect the sealed SQL, retained backup and activation checkpoint. If all sealed migrations completed, repair the recorded runtime and run recover-database-maintenance --sha <failed SHA> --attempt <failed attempt UUID>; when candidate start and current switch were not attempted, also pass --serving-sha <restored predecessor SHA>. Partial or unknown SQL requires operator repair before this verifier can accept it. Do not restore the live database or repeat SQL merely to clear this failure.';
const MAINTENANCE_LEFT_BEFORE_MUTATION_STEP =
  'The maintenance failed before its migration began, so the database is untouched, but restoring the surface and processes was not proven. Repair the recorded cause, then run recover-database-maintenance --sha <failed SHA> --attempt <failed attempt UUID> (the node serves the predecessor, which the command reads): it proves the migrations still pending, restores the surface once more and closes the record. Do not restore the database.';
const MAINTENANCE_UNAVAILABLE_STEP =
  'Maintenance evidence is unavailable. Keep the active generation, inspect the durable maintenance record and backup before any recovery; do not repeat or roll back the database mutation.';

/** A failure while a maintenance window may be open: record it and name the next step. */
export async function recordMaintenanceFailure(
  context: ReleaseRunContext,
  error: unknown,
): Promise<void> {
  const { databaseEvidence } = context;
  /* The live journal, held by its own contract; the attempt archives it with opaque proofs. */
  let maintenance: DatabaseMaintenanceEvidence | null;
  try {
    maintenance = await requireManualDatabaseRecovery(context.options, error);
  } catch (maintenanceError) {
    maintenance = null;
    context.failures.push(maintenanceError);
  }
  databaseEvidence.maintenance = maintenance;
  context.databaseChanged = maintenance?.mutationStartedAt !== null;
  if (maintenance?.status === 'exited')
    requireManualRecovery(
      context,
      'database-maintenance-exited-unverified',
      MAINTENANCE_EXITED_STEP,
    );
  else if (maintenance)
    requireManualRecovery(
      context,
      'database-maintenance-left-open',
      maintenance.mutationStartedAt === null &&
        maintenance.processQuiescenceFailure?.recoveryAllowed !== false
        ? MAINTENANCE_LEFT_BEFORE_MUTATION_STEP
        : MAINTENANCE_LEFT_STEP,
    );
  else
    requireManualRecovery(
      context,
      'database-maintenance-evidence-unavailable',
      MAINTENANCE_UNAVAILABLE_STEP,
    );
}

/**
 * Takes the database transition of a sealed candidate as the run's own.
 *
 * Once a transition is sealed a later stage may only repeat it: a different one means the
 * candidate was sealed against another database state. A maintenance transition makes the
 * measured availability disruptive by definition.
 */
export function adoptDatabaseTransition(
  context: ReleaseRunContext,
  transition: DatabaseTransitionPlan | null,
): void {
  if (!transition) return;
  if (
    context.sealedDatabaseTransition &&
    canonicalJson(context.sealedDatabaseTransition) !== canonicalJson(transition)
  ) {
    throw new Error('Database transition differs from the sealed candidate');
  }
  const { databaseEvidence } = context;
  context.sealedDatabaseTransition = transition;
  databaseEvidence.strategy = transition.strategy;
  databaseEvidence.pendingDetected = transition.pendingMigrations.length > 0;
  databaseEvidence.pendingFingerprint = transition.pendingFingerprint;
  databaseEvidence.safety = transition.safety;
  databaseEvidence.transition = transition;
  if (transition.strategy === 'maintenance') {
    context.availability = {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    };
  }
}

/** Starts measuring availability for `strategy` unless the project declares none or it already runs. */
export async function startAvailabilityObserver(
  context: ReleaseRunContext,
  strategy: ReleaseRunContext['availability']['targetBindingStrategy'],
): Promise<void> {
  const measurement = context.options.project.availabilityMeasurement;
  if (!measurement || context.availabilityObserver) return;
  context.availabilityObserver = new ReleaseAvailabilityObserver(measurement, strategy);
  await context.availabilityObserver.start();
}

/** The `migrate` stage: plan the transition once, start measuring a disruptive one, apply the migrations. */
export function migrateStage(context: ReleaseRunContext): Promise<void> {
  const { options, databaseEvidence } = context;
  return runRuntimeStage(
    context,
    'migrate',
    'Database migrate',
    async (privateEnvironment) => {
      context.sealedDatabaseTransition ??= await measureStageOperation(
        'transition-plan',
        () =>
          planDatabaseTransition(
            options,
            databaseInspectionContextFor(options, privateEnvironment),
          ),
      );
      adoptDatabaseTransition(context, context.sealedDatabaseTransition);
      if (
        options.command === 'auto' &&
        context.sealedDatabaseTransition?.strategy === 'maintenance'
      )
        await startAvailabilityObserver(context, 'disruptive');
      let evidence: Awaited<ReturnType<typeof migrateRelease>>;
      try {
        evidence = await measureStageOperation('migration', () =>
          migrateRelease(
            options,
            privateEnvironment,
            context.sealedDatabaseTransition,
            context.activationAttempt,
          ),
        );
      } catch (error) {
        databaseEvidence.migrations = {
          status: 'not-measured',
          reason: 'migration-outcome-unknown',
        };
        throw error;
      }
      Object.assign(databaseEvidence, evidence);
      databaseEvidence.stageEntered = evidence.mode === 'executed';
      context.databaseChanged = evidence.migrationsApplied || evidence.mutationPossible;
    },
  );
}

/** The `seed` stage: initial product data, when the database says it is needed. */
export function seedStage(context: ReleaseRunContext): Promise<void> {
  return runRuntimeStage(
    context,
    'seed',
    'Seed initial product data',
    async (privateEnvironment) => {
      context.databaseEvidence.seedExecuted = await seedInitialRelease(
        context.options,
        privateEnvironment,
      );
      if (context.databaseEvidence.seedExecuted) context.databaseChanged = true;
    },
  );
}

/**
 * The gates whose verdict needed a database, run once there is one.
 *
 * Position is the entire point. A test that queries the product database fails before
 * `migrate` has applied the schema, so a release whose gates all ran in `prepare` never
 * reached the stage that would have made them pass. On a database that is deliberately empty
 * (a first deployment, a planned recreation) that is a closed loop: the schema needs a
 * release, and the release needs the schema. They are moved, not skipped; a project that
 * declares no database-reading gate has none here and this does nothing at all.
 */
export async function databaseGateStage(
  context: ReleaseRunContext,
  persist = true,
): Promise<void> {
  const { options, layout } = context;
  if (context.databaseGates.length === 0) return;
  const executed = await runStage(
    context,
    'database-gates',
    'Gates that read the database',
    async () => {
      const evidence = context.gateEvidence;
      const env = {
        ...(await gateEnvironmentFor(options)),
        ...(await databaseGateHandoffEnvironmentFor(options)),
        ...context.gateProgressEnvironment,
      };
      return withStateLinksAt(layout, candidateGateStateRoot(options), () =>
        runReleaseGateBatches({
          project: options.project,
          projectRoot: layout.releaseRoot,
          plan: options.plan,
          env,
          reading: 'database',
          completedGates:
            evidence?.mode === 'split-executed'
              ? [...evidence.sourceGates, ...evidence.targetGates]
              : evidence && 'gates' in evidence
                ? evidence.gates
                : [],
        }),
      );
    },
  );
  const evidence = context.gateEvidence;
  if (evidence?.mode === 'executed' || evidence?.mode === 'split-executed') {
    context.gateEvidence = { ...evidence, databaseGates: executed };
    if (persist) await recordDatabaseGates(layout, executed);
  }
}

/** The `content` stage: declared content scopes, with how far they got kept for a manual recovery. */
export async function contentStage(context: ReleaseRunContext): Promise<void> {
  const { options } = context;
  context.contentEvidence = await runRuntimeStage(
    context,
    'content',
    'Synchronize declared content',
    (privateEnvironment) => mutateReleaseContent(options, privateEnvironment),
  );
  context.contentProgress = await readContentMutationProgress(options);
  if (context.contentEvidence?.mutationApplied) {
    context.contentMutationApplied = true;
    context.databaseChanged = true;
  }
}
