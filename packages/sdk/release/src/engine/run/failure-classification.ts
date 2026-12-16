import { processActivationFailureRequiresRollback } from '../../process/process-activation.ts';
import { recoverFailedActivation } from '../activation-recovery.ts';
import { failedBeforeMaintenanceOpened } from '../database-maintenance.ts';
import { readDatabaseMaintenanceEvidence } from '../database-maintenance-state.ts';
import { getActiveReleaseSha } from '../layout.ts';
import { releaseProcessContextFor } from '../release-process-context.ts';
import type { ReleaseStage } from '../schema-core.ts';
import { readContentMutationProgress } from '../stages/content.ts';
import { activationOptions } from './activation-stages.ts';
import type { ReleaseRunContext } from './context.ts';
import { recordMaintenanceFailure, requireManualRecovery } from './database-stages.ts';

const CONTENT_PARTIAL_STEP =
  "Content mutation may be partially applied. Read this attempt's content progress, finish or reverse the remaining scopes, then release again.";

/** A published target is preserved even when its final receipt or observer fails. */
export function recordPublicationFailure(context: ReleaseRunContext): boolean {
  const publication = context.runtimePublication;
  if (publication.status !== 'published' && publication.status !== 'unknown')
    return false;
  if (publication.status === 'published')
    requireManualRecovery(
      context,
      'runtime-published-finalisation-failed',
      `Runtime ${publication.targetSha} is published in the node registry; this attempt failed after publication. Preserve the serving target and inspect the failed finalisation/receipt boundary before finishing this exact release. The predecessor does not verify this target.`,
    );
  else
    requireManualRecovery(
      context,
      'runtime-publication-unknown',
      'Runtime publication was attempted but its readback is unavailable. Inspect the node registry and serving bindings before recovery; do not infer an unpublished or a rolled-back target.',
    );
  return true;
}

/** Whether a failed maintenance window was restored before the database mutation started. */
function restoredBeforeMutation(context: ReleaseRunContext): boolean {
  const { maintenance } = context.databaseEvidence;
  return (
    maintenance?.mutationStartedAt === null &&
    maintenance.recovery === 'restored-before-mutation'
  );
}

/** What a failed database or content stage may have changed, and what a person must do about content. */
async function recordMutationState(
  context: ReleaseRunContext,
  restored: boolean,
): Promise<void> {
  const { failedStage, databaseEvidence } = context;
  if (failedStage === 'migrate' || failedStage === 'seed' || failedStage === 'content') {
    /* A maintenance that failed before its migration began changed nothing, restored or not. */
    const untouched =
      restored || databaseEvidence.maintenance?.mutationStartedAt === null;
    databaseEvidence.mutationPossible = !untouched;
    context.databaseChanged = !untouched;
  }
  if (failedStage === 'content' || context.contentMutationApplied)
    requireManualRecovery(context, 'content-partially-applied', CONTENT_PARTIAL_STEP);
  if (failedStage === 'content') {
    try {
      context.contentProgress = await readContentMutationProgress(context.options);
    } catch {
      context.contentProgress = null;
    }
  }
}

/**
 * Rolls a failed activation back when the failure left the new release serving or a process
 * partly moved, or when a first release declared how to recover.
 *
 * A database in maintenance is never rolled back here: its recovery is a person's, named in
 * the attempt, because the database mutation can be neither repeated nor reversed by code. A run
 * no runtime stage admitted holds no private snapshot and started nothing there is to recover.
 */
async function recoverActivation(
  context: ReleaseRunContext,
  error: unknown,
): Promise<void> {
  if (recordPublicationFailure(context)) return;
  const { options, previousSha, failedStage, privateEnvironment } = context;
  const activeAfterFailure = await getActiveReleaseSha(context.layout);
  const partialProcessMutation =
    failedStage === 'activate' && processActivationFailureRequiresRollback(error);
  if (
    !privateEnvironment ||
    (failedStage !== 'activate' && failedStage !== 'verify') ||
    context.databaseEvidence.strategy === 'maintenance' ||
    options.command === 'rollback' ||
    !(
      activeAfterFailure === options.sha ||
      partialProcessMutation ||
      (!previousSha &&
        options.project.processSupervisor.recoverInitial !== undefined &&
        (context.processActivation?.progress?.currentSwitch === 'completed' ||
          context.processActivation?.progress?.candidateStart === 'observed'))
    )
  )
    return;
  const recovered = await recoverFailedActivation({
    /* The predecessor returns the way the candidate was activated: a restart when it restarted. */
    options: activationOptions(context),
    previousSha,
    activeAfterFailure,
    databaseChanged: context.databaseChanged,
    activationAttempt: context.activationAttempt,
    processActivation: context.processActivation,
    privateEnvironment,
  });
  context.recovery = recovered.recovery;
  for (const reason of recovered.reasons) {
    if (!context.recoveryReasons.includes(reason)) context.recoveryReasons.push(reason);
  }
  for (const step of recovered.steps) {
    if (!context.recoverySteps.includes(step)) context.recoverySteps.push(step);
  }
  context.failures.push(...recovered.failures);
}

/**
 * The route threw: record which stage failed, what the database and content may have become,
 * and recover the activation when that is safe. The failure itself is the first entry of
 * `failures`, ahead of any failure the recovery adds.
 */
export async function classifyFailure(
  context: ReleaseRunContext,
  error: unknown,
  failedStage: ReleaseStage = context.progress.activeStage,
): Promise<void> {
  context.failedStage = failedStage;
  const { databaseEvidence } = context;
  if (databaseEvidence.strategy === 'maintenance') {
    try {
      databaseEvidence.maintenance = await readDatabaseMaintenanceEvidence(
        context.options,
      );
    } catch (maintenanceReadError) {
      context.failures.push(maintenanceReadError);
    }
  }
  /* A window that never opened was not left open: nothing for an operator to close. */
  const restored =
    restoredBeforeMutation(context) || failedBeforeMaintenanceOpened(error);
  await recordMutationState(context, restored);
  context.failures.push(error);
  if (databaseEvidence.strategy === 'maintenance' && !restored)
    await recordMaintenanceFailure(context, error);
  await recoverActivation(context, error);
  await retireStoppedCandidates(context);
}

/**
 * Removes the candidates this release started and the supervisor no longer runs, when the
 * activation itself failed before it completed: a candidate that crashed until it was given up
 * never served, and must not stand as the predecessor of the next release.
 *
 * This is the one place a stopped registration is removed without proof that its descendants
 * closed, and the conditions keep it that narrow: the activation attempted a candidate start and
 * did not complete, so no candidate of this release was ever judged ready. A release that fails
 * in `verify` has a completed activation; its candidates served, and a stopped one is left to the
 * stop policy and the operator. Live candidates and the rows a recovery restored are not this
 * release's stopped rows either. What was removed is a recovery step; a removal that fails is one
 * more failure of the attempt, never a hidden one.
 */
async function retireStoppedCandidates(context: ReleaseRunContext): Promise<void> {
  const { options, failedStage, processActivation } = context;
  const retire = options.project.processSupervisor.retireStoppedCandidates;
  const progress = processActivation?.progress;
  if (
    !retire ||
    options.processMode !== 'supervisor' ||
    failedStage !== 'activate' ||
    !processActivation ||
    !progress ||
    progress.activationCompleted ||
    progress.candidateStart === 'not-attempted'
  )
    return;
  const started = Object.entries(processActivation.actions)
    .filter(([, action]) => action !== 'skip')
    .map(([name]) => name);
  if (started.length === 0) return;
  try {
    const retired = await retire(releaseProcessContextFor(options), {
      processes: started,
    });
    if (retired.length > 0)
      context.recoverySteps.push(
        `Removed the registration of ${retired.join(', ')}: this release started it, it stopped before the activation completed, and the next release starts it afresh.`,
      );
  } catch (retirementError) {
    context.failures.push(retirementError);
  }
}
