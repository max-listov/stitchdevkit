import { randomUUID } from 'node:crypto';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import {
  type ReleaseActivationAttempt,
  ReleaseActivationAttemptSchema,
} from '../managed-application/application-activation-attempt.ts';
import type { ProcessActivationEvidence } from '../process/process-activation.ts';
import { recoverInitialRelease } from './initial-recovery.ts';
import { createReleaseLayout, pathExists } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import { withResolvedNodeRuntimeLauncher } from './node-runtime-launcher.ts';
import { type ReleaseOptions, ReleaseOptionsSchema } from './options-schema.ts';
import type { ReleaseRecoveryReason } from './recovery-reason.ts';
import { activateRelease } from './stages/activate.ts';
import { restoreActivationRoutes } from './stages/activate-routes.ts';
import type { PendingPredecessorHandoff } from './stages/activation-supervisor.ts';
import { verifyRelease } from './stages/verify.ts';

/**
 * What recovery decided. `manual-required` always carries at least one reason, so a new
 * path that gives up without naming why does not compile.
 */
type ActivationRecoveryOutcome =
  | {
      recovery: 'manual-required';
      reasons: [ReleaseRecoveryReason, ...ReleaseRecoveryReason[]];
      steps: string[];
      failures: unknown[];
    }
  | {
      recovery: 'not-needed' | 'rolled-back' | 'unavailable';
      reasons: [];
      steps: string[];
      failures: unknown[];
    };

/** Activate and verify the retained predecessor; the engine's own path unless a test answers. */
async function restorePredecessor(
  rollbackOptions: ReleaseOptions,
  recoveryAttempt: ReleaseActivationAttempt,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<void> {
  const rollbackActivation = await activateRelease(rollbackOptions, privateEnvironment, {
    activation: recoveryAttempt,
    automaticRecovery: true,
  });
  await verifyRelease(rollbackOptions, privateEnvironment, {
    activation: recoveryAttempt,
    databaseMode: 'not-checked',
    processActivation: rollbackActivation,
  });
}

/**
 * Roll back across a supervisor migration boundary: undo the newly started target supervisor,
 * restore the stopped predecessor and its Wire bindings, then put back any nginx route bytes
 * the candidate replaced.
 */
async function restoreSupervisorHandoffPredecessor(
  options: ReleaseOptions,
  activeAfterFailure: string | null,
  handoff: PendingPredecessorHandoff,
): Promise<void> {
  const activeLayout = activeAfterFailure
    ? createReleaseLayout({ ...options, sha: activeAfterFailure })
    : null;
  const activeMetadata =
    activeLayout && (await pathExists(activeLayout.metadataPath))
      ? await readReleaseMetadata(activeLayout)
      : null;
  const candidateRouteCheckpoints = activeMetadata?.routeCheckpoints ?? [];
  await handoff.restore();
  if (candidateRouteCheckpoints.length > 0) {
    await restoreActivationRoutes({
      checkpoints: candidateRouteCheckpoints,
      ...(options.nodeStateRoot ? { stateRoot: options.nodeStateRoot } : {}),
      ...(options.nodeProfileFile ? { profileFile: options.nodeProfileFile } : {}),
    });
  }
}

/** Restore the predecessor under the declared policy without republishing its manifest. */
export async function recoverFailedActivation({
  options,
  previousSha,
  activeAfterFailure,
  databaseChanged,
  activationAttempt,
  processActivation,
  pendingPredecessorHandoff,
  privateEnvironment,
  restore = restorePredecessor,
  restoreInitial = recoverInitialRelease,
}: {
  options: ReleaseOptions;
  previousSha: string | null;
  activeAfterFailure: string | null;
  databaseChanged: boolean;
  activationAttempt: ReleaseActivationAttempt;
  processActivation?: ProcessActivationEvidence;
  /** Stopped legacy predecessor held open across verification for a supervisor migration release. */
  pendingPredecessorHandoff?: PendingPredecessorHandoff;
  /** The run's private snapshot; a restored predecessor is activated and verified with it. */
  privateEnvironment: PrivateRuntimeEnvironment;
  /** Activate and verify the retained predecessor. */
  restore?: typeof restorePredecessor;
  /** Restore the pre-DevKit predecessor of an initial release. */
  restoreInitial?: typeof recoverInitialRelease;
}): Promise<ActivationRecoveryOutcome> {
  const steps: string[] = [];
  const failures: unknown[] = [];
  const reasons: ReleaseRecoveryReason[] = [];
  const requireManualRecovery = (reason: ReleaseRecoveryReason, step: string) => {
    reasons.push(reason);
    steps.push(step);
  };
  const manual = (
    reason: ReleaseRecoveryReason,
    manualSteps: string[],
  ): ActivationRecoveryOutcome => ({
    recovery: 'manual-required',
    reasons: [reason],
    failures: [],
    steps: manualSteps,
  });
  let restored: 'rolled-back' | 'unavailable' = 'unavailable';
  const policy = databaseChanged
    ? options.project.recovery.verificationFailure.withDatabaseChanges
    : options.project.recovery.verificationFailure.withoutDatabaseChanges;
  const progress = processActivation?.progress;
  if (progress && !progress.activationCompleted) {
    const stops = [
      ...(processActivation?.operations.flatMap((operation) => operation.stops ?? []) ??
        []),
      ...(processActivation?.predecessorRetirement?.stops ?? []),
    ];
    const unknownStops = stops
      .filter((stop) => stop.commandIssued && stop.observedStopped == null)
      .map((stop) => stop.name)
      .sort();
    if (
      progress.candidateStart === 'not-attempted' &&
      progress.predecessorStop === 'not-attempted' &&
      progress.currentSwitch === 'not-attempted'
    ) {
      const notStarted = `Candidate ${options.sha} was not started; no predecessor stop was issued. Fix the refusal, then deploy the candidate. The previous runtime does not verify the candidate.`;
      return databaseChanged
        ? manual('database-changes-block-rollback', [
            notStarted,
            'Database or content mutations may have occurred. Inspect their recorded progress and declared compatibility before retrying; an unchanged runtime does not reverse those mutations.',
          ])
        : { recovery: 'not-needed', reasons: [], failures: [], steps: [notStarted] };
    }
    const stopped = stops
      .filter((stop) => stop.observedStopped === true)
      .map((stop) => stop.name)
      .sort();
    const untouched = Object.keys(processActivation?.before ?? {})
      .filter((name) => !stops.some((stop) => stop.name === name && stop.commandIssued))
      .sort();
    if (
      progress.candidateStart === 'not-attempted' &&
      progress.currentSwitch === 'not-attempted'
    ) {
      return manual('candidate-not-started-stop-incomplete', [
        `Candidate ${options.sha} was not started. The predecessor stop wave did not complete; observed stopped: ${stopped.join(', ') || 'none'}. Untouched: ${untouched.join(', ') || 'none'}. Restore only the stopped predecessor processes using their captured bindings/definitions, keep untouched instances, then deploy the candidate with its admitted stop contract. Do not verify the old runtime as the candidate or perform a full runtime rollback.`,
        ...(unknownStops.length
          ? [
              `Stop readback is unavailable for ${unknownStops.join(', ')}. Inspect those exact instances before deciding which predecessors can be restored.`,
            ]
          : []),
        ...(databaseChanged
          ? [
              'Database mutations may have occurred; inspect the recorded database evidence before retrying. Runtime restoration does not reverse database changes.',
            ]
          : []),
      ]);
    }
    if (
      policy === 'manual' ||
      (progress.currentSwitch !== 'completed' && progress.candidateStart !== 'observed')
    )
      return manual('activation-unfinished', [
        `Candidate ${options.sha} start is ${progress.candidateStart}; current switch is ${progress.currentSwitch}, but activation is unfinished. Reconcile the captured process and route checkpoints before target verification. Do not infer success from the current link or from the previous runtime.`,
        ...(databaseChanged
          ? [
              'Inspect the recorded database mutation evidence; runtime recovery does not reverse database changes.',
            ]
          : []),
      ]);
  }
  if (!previousSha) {
    if (policy === 'manual' || databaseChanged) {
      requireManualRecovery(
        policy === 'manual'
          ? 'recovery-policy-manual'
          : 'database-changes-block-rollback',
        'Initial release failed; database/manual recovery policy prevents automatic predecessor restoration.',
      );
    } else {
      try {
        restored = (await restoreInitial(options)) ? 'rolled-back' : 'unavailable';
      } catch (recoveryError) {
        requireManualRecovery(
          'initial-restoration-failed',
          'Initial predecessor restoration failed; inspect the preserved initial-adoption checkpoint before another activation.',
        );
        failures.push(recoveryError);
      }
    }
  } else if (policy === 'manual') {
    requireManualRecovery(
      'recovery-policy-manual',
      `Target ${options.sha} completed activation but is unverified. Recovery policy is "manual": fix the failure and verify this exact target; otherwise use the declared rollback procedure to restore retained code ${previousSha} only after checking the declared recovery policy and database compatibility. The previous runtime cannot verify the target. Re-running the same deploy does not finish verification.`,
    );
  } else {
    try {
      if (pendingPredecessorHandoff) {
        await restoreSupervisorHandoffPredecessor(
          options,
          activeAfterFailure,
          pendingPredecessorHandoff,
        );
      } else {
        const previousProject = await withResolvedNodeRuntimeLauncher({
          project: options.project,
          sha: previousSha,
          command: 'rollback',
          mode: 'retained-only',
          nodeStateRoot: options.nodeStateRoot,
        });
        const rollbackOptions = ReleaseOptionsSchema.parse({
          ...options,
          project: previousProject,
          command: 'rollback',
          sha: previousSha,
          expectedCurrent: activeAfterFailure ?? undefined,
          sourceBundle: undefined,
          plan: undefined,
          /* A project of files has no process to name: the link alone returns. */
          rollbackProcesses:
            options.project.processes.length === 0 ? undefined : options.plan?.processes,
        });
        const recoveryAttempt = ReleaseActivationAttemptSchema.parse({
          ...activationAttempt,
          activationId: randomUUID(),
          purpose: 'recovery',
          sha: previousSha,
        });
        await restore(rollbackOptions, recoveryAttempt, privateEnvironment);
      }
      // The failed candidate is published only after verification. Its failure
      // therefore leaves the previous active registry authoritative; automatic
      // recovery must not reinterpret or rewrite that retained release through
      // the candidate's newer contract.
      restored = 'rolled-back';
    } catch (recoveryError) {
      requireManualRecovery(
        'rollback-incomplete',
        `Automatic rollback to ${previousSha} did not complete, so the host may hold the new release activated beside a previous supervisor that is still bound. Reconcile the supervisor and run \`recover-unsettled-activation\` (if the serving processes are healthy) or \`deploy --rollback <sha>\` explicitly — the failure below says which step stopped.`,
      );
      failures.push(recoveryError);
    }
  }
  const [first, ...rest] = reasons;
  return first
    ? { recovery: 'manual-required', reasons: [first, ...rest], steps, failures }
    : { recovery: restored, reasons: [], steps, failures };
}
