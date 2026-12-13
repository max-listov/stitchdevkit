import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { runConfirmedInstallation } from '../deployment/install-execution.ts';
import { assertObservationJournalFollowed } from '../node/observation/journal-regression.ts';
import { describeAttemptFailure } from './attempt.ts';
import { clearActiveReleaseControl } from './control.ts';
import { verifyCurrentRelease } from './current-verification.ts';
import { type ReleaseOptions, ReleaseOptionsSchema } from './options-schema.ts';
import { withReleaseDiskClaimLifecycle } from './release-disk-reservation.ts';
import { writeAttempt } from './run/attempt-record.ts';
import { openReleaseRun, type ReleaseRunContext } from './run/context.ts';
import { classifyFailure } from './run/failure-classification.ts';
import { finalizeRelease } from './run/finalize.ts';
import { writeVerifiedReceipt } from './run/receipt.ts';
import { runRoute } from './run/routes.ts';
import { finishStageLog } from './run/stage-runner.ts';
import { assertCanonicalRuntimeRoot } from './runtime-root-canonical.ts';
import { activateStageLog } from './stage-log.ts';

/**
 * What a caller supplies to replace the engine's own fresh verification of the serving
 * release: a runner that already holds the node's verification evidence passes it here.
 */
export type ReleaseFinalization = {
  verifyFresh?: () => Promise<void>;
  afterAdmission?: (options: ReleaseOptions) => Promise<void>;
  deploymentInstallEnvironmentBytes?: Uint8Array;
};

/** The failure of a run: the one error, or all of them when several stages failed. */
function releaseFailure(failures: readonly unknown[]): unknown {
  return failures.length === 1
    ? failures[0]
    : new AggregateError(
        failures,
        `Release failed in multiple stages: ${failures
          .map((error) => describeAttemptFailure(error))
          .join('; ')}`,
      );
}

/**
 * The terminal state of a run that left no failure: the receipt of a verified `auto` or
 * `deploy`, then the attempt as `rehearsed` (`rehearse`, `prewarm`) or `verified`. The
 * active-release control is cleared however this ends.
 */
async function concludeVerified(context: ReleaseRunContext): Promise<void> {
  const { command } = context.options;
  try {
    if (context.pendingPredecessorHandoff) {
      const handoff = context.pendingPredecessorHandoff;
      context.pendingPredecessorHandoff = null;
      await handoff.forget();
    }
    if (command === 'auto' || command === 'deploy')
      await writeVerifiedReceipt(context, command);
    await writeAttempt(
      context,
      command === 'rehearse' || command === 'prewarm' ? 'rehearsed' : 'verified',
    );
    await finishStageLog(context);
    await context.runProgress?.finish('passed');
  } finally {
    await clearActiveReleaseControl(context.layout, context.activeControl);
  }
}

/** The terminal state of a failed run: the failed attempt, then the failure itself. */
async function concludeFailed(context: ReleaseRunContext): Promise<never> {
  const failure = releaseFailure(context.failures);
  const failures: unknown[] = [failure];
  try {
    context.stageLog?.failure(describeAttemptFailure(failure));
    await writeAttempt(context, 'failed', failure);
  } catch (evidenceError) {
    failures.push(evidenceError);
  } finally {
    try {
      await finishStageLog(context);
    } catch (logError) {
      failures.push(logError);
    }
    await context.runProgress?.finish('failed', context.failedStage);
    try {
      await clearActiveReleaseControl(context.layout, context.activeControl);
    } catch (controlError) {
      failures.push(controlError);
    }
  }
  throw failures.length === 1
    ? failure
    : new AggregateError(
        failures,
        `Release failed and terminal evidence could not be completed: ${describeAttemptFailure(failure)}`,
      );
}

/**
 * One release run, as the list of its steps: admit and open, run the command's route,
 * classify a failure, finalize (cleanup and fresh verification), conclude.
 *
 * The command lives in `options.command`; the route table in `run/routes.ts` dispatches on it
 * and callers pass the parsed options through without dispatching again.
 */
async function runReleaseOwned(
  input: ReleaseOptions,
  finalization?: ReleaseFinalization,
): Promise<void> {
  const context = await openReleaseRun(input, finalization?.afterAdmission);
  if (context.stageLog) activateStageLog(context.stageLog);
  await writeAttempt(context, 'running');
  try {
    await runRoute(context);
  } catch (error) {
    await classifyFailure(context, error);
  }
  await finalizeRelease(context, finalization);
  if (context.failures.length === 0) {
    try {
      return await concludeVerified(context);
    } catch (error) {
      await classifyFailure(context, error);
    }
  }
  return concludeFailed(context);
}

/** Invocation completion settles only its own filesystem capacity claims. */
export async function runRelease(
  ...args: Parameters<typeof runReleaseOwned>
): Promise<Awaited<ReturnType<typeof runReleaseOwned>>> {
  /* Before the first write: a root reached through a link fails later as a path mismatch. */
  if (args[0].project.runtimeRoot)
    await assertCanonicalRuntimeRoot(args[0].project.runtimeRoot);
  /* Before the first write: a journal the node read further than it now reaches is sealed first. */
  const observed = resolveReleaseObservationIdentity(args[0].project);
  if (args[0].project.runtimeRoot && args[0].nodeObservationStateRoot && observed)
    await assertObservationJournalFollowed({
      stateRoot: args[0].nodeObservationStateRoot,
      identity: observed,
      runtimeRoot: args[0].project.runtimeRoot,
    });
  if (args[0].command === 'verify') {
    const options = ReleaseOptionsSchema.parse(args[0]);
    return verifyCurrentRelease(
      options.project,
      options.processMode,
      options.plan,
      {
        nodeStateRoot: options.nodeStateRoot,
        nodeProfileFile: options.nodeProfileFile,
      },
      options.sha,
    );
  }
  const run = () => withReleaseDiskClaimLifecycle(() => runReleaseOwned(...args));
  return args[0].deploymentInstall
    ? runConfirmedInstallation(args[0], run, args[1]?.deploymentInstallEnvironmentBytes)
    : run();
}
