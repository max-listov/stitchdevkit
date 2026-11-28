import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { GitShaSchema, mkdirExactMode } from '../../../src/index.ts';
import type { ReleaseTransition } from '../../../src/release-transition.ts';
import {
  assertSingleCommandDeployConfig,
  type ReleaseDeployConfig,
} from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  prepareDeploymentCandidate,
  runPrepareCandidateCli,
} from '../deployment/candidate.ts';
import { runDeploymentInstallCli } from '../deployment/install-cli.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { withDiagnosticCommandOutput } from '../engine/command-output.ts';
import {
  finishReleaseProgress,
  finishReleaseProgressFromAttempt,
} from '../progress/attempt-finished.ts';
import {
  defaultReleaseProgressFile,
  pruneReleaseProgress,
} from '../progress/progress-location.ts';
import { ReleaseProgress, withReleaseProgress } from '../progress/progress-stream.ts';
import { assertReleaseConfigurationCommitted } from '../release/configuration-commit.ts';
import {
  describeJournalRecord,
  failedReleaseResult,
  formatReleaseResult,
} from '../release/result.ts';
import {
  type MirrorOutcome,
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../release/result-schema.ts';
import {
  formatReleaseTerminalResult,
  parseReleaseTerminalResultArguments,
  RELEASE_TERMINAL_RESULT_USAGE,
  readReleaseTerminalResult,
} from '../release/terminal-result.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  previewServingDatabaseMaintenanceRecovery,
  recoverServingDatabaseMaintenance,
} from '../transports/database-maintenance-recovery.ts';
import { recoverServingDeploymentReservations } from '../transports/deployment-reservation-recovery.ts';
import { ReleaseInvocationFailure } from '../transports/invocation-failure.ts';
import { createReleaseMirror } from '../transports/mirror.ts';
import { writeMirrorIntent } from '../transports/mirror-intent.ts';
import { runMirrorSync } from '../transports/mirror-sync.ts';
import { operatorOutcomeJournal } from '../transports/operator-outcome-journal.ts';
import { cancelRemoteRelease } from '../transports/release-control.ts';
import { concludeReleaseTransition } from '../transports/release-transition-conclude.ts';
import {
  reanchorEquivalentProductionHistory,
  repairProjectHistory,
} from '../transports/repair.ts';
import { resolveActiveProductionSha } from '../transports/repository.ts';
import { RollbackOutcomeUnavailable, rollbackProject } from '../transports/rollback.ts';
import {
  type DeployRequest,
  deployUsage,
  parseDeployRequest,
} from '../transports/schemas.ts';
import { collectServingGarbage } from '../transports/serving-gc.ts';
import { verifyServingRelease } from '../transports/verify.ts';
import { deployProject, resolveRequestedPlan } from './auto-deploy.ts';
import { runPlanCli, runPrewarmCli } from './deploy-plan-cli.ts';
import { ReleaseUsageError } from './release-usage-error.ts';
import { parseDatabaseMaintenanceRecoveryArguments } from './runner-database-maintenance-recovery.ts';
import { parseDeploymentReservationRecoveryArguments } from './runner-deployment-reservation-recovery.ts';

interface ReleaseCliObserver {
  /**
   * Called once with the exact terminal result and, for a release this operator
   * ran against the node, its transition. Fail-open: a failure is recorded in
   * the result's `observers.hook`, never raised.
   */
  terminal?(
    result: ReleaseCommandResult,
    transition: ReleaseTransition | null,
  ): void | Promise<void>;
}

/** The HEAD a failed deploy reports; empty when git exits non-zero. */
async function currentHead(projectRoot: string): Promise<string> {
  return (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    })
  ).stdout;
}

async function notifyTerminalObserver(
  observer: ReleaseCliObserver | undefined,
  result: ReleaseCommandResult,
): Promise<void> {
  try {
    await observer?.terminal?.(result, null);
  } catch (error) {
    console.error(`⚠ terminal release observer failed: ${String(error)}`);
  }
}

export async function runDeployCli(
  config: ReleaseDeployConfig,
  args: string[],
  observer?: ReleaseCliObserver,
): Promise<ReleaseCommandResult | null> {
  if (args[0] === 'deployment-install') {
    process.exitCode = await runDeploymentInstallCli(config, args.slice(1));
    return null;
  }
  if (args[0] === 'prepare') {
    await runPrepareCandidateCli(config, args.slice(1));
    return null;
  }
  if (args[0] === 'result') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(RELEASE_TERMINAL_RESULT_USAGE);
      return null;
    }
    const request = parseReleaseTerminalResultArguments(args.slice(1));
    const result = await readReleaseTerminalResult({ config, request: request.request });
    /* An operator that ended before the verdict left its stream open; the node's attempt closes it. */
    const progressFile =
      request.progressFile ??
      (await defaultReleaseProgressFile(
        config.projectRoot,
        request.request.invocationId,
      ));
    const finish = async () => {
      const progress = ReleaseProgress.resume(progressFile, request.request.invocationId);
      if (progress && !progress.closed)
        finishReleaseProgressFromAttempt(progress, result.attempt);
      progress?.dispose();
    };
    if (result.attempt.command !== 'rollback') await finish();
    else if (await Bun.file(progressFile).exists()) {
      await withRollbackProgressLock(progressFile, finish);
    }
    console.log(
      request.json ? JSON.stringify(result) : formatReleaseTerminalResult(result),
    );
    return null;
  }
  if (args[0] === 'plan') {
    await runPlanCli(config, args.slice(1));
    return null;
  }
  if (args[0] === 'recover-deployment-reservations') {
    const {
      nodeStateRoot: _nodeState,
      nodeProfileFile: _nodeProfile,
      ...request
    } = parseDeploymentReservationRecoveryArguments(args.slice(1), false);
    console.log(
      JSON.stringify({
        deploymentReservationRecovery: await recoverServingDeploymentReservations({
          config,
          request,
        }),
      }),
    );
    return null;
  }
  if (args[0] === 'recover-database-maintenance') {
    const recovery = parseDatabaseMaintenanceRecoveryArguments(args.slice(1), false);
    const request = {
      config,
      sha: recovery.sha,
      servingSha: recovery.servingSha,
      attemptId: recovery.attemptId,
      retiredReleaseRoot: recovery.releaseRoot,
      ...(recovery.operatorRecovery &&
      recovery.operatorReceipt &&
      recovery.operatorReceiptDigest
        ? {
            operatorRecovery: {
              receipt: recovery.operatorReceipt,
              sha256: recovery.operatorReceiptDigest,
            },
          }
        : {}),
    };
    console.log(
      JSON.stringify(
        recovery.dryRun
          ? await previewServingDatabaseMaintenanceRecovery(request)
          : await recoverServingDatabaseMaintenance(request),
      ),
    );
    return null;
  }
  if (args[0] === 'prewarm') {
    await runPrewarmCli(config, args.slice(1));
    return null;
  }
  if (args[0] === 'mirror-sync') {
    const outcome = await runMirrorSync(config);
    console.log(JSON.stringify({ mirrorSync: outcome }));
    return null;
  }
  /*
   * Answered before anything runs. It used to reach the option parser, which
   * threw `Unknown deploy option: --help` — and only after `release:prepare`
   * had already reinstalled dependencies, so asking what the options are cost
   * a full prepare and still did not answer.
   */
  if (args.includes('--help') || args.includes('-h')) {
    console.log(deployUsage());
    return null;
  }
  if (args[0] === 'cancel') {
    if (args.length !== 3 || args[1] !== '--sha' || !args[2]) {
      throw new ReleaseUsageError(
        'deploy cancel takes exactly --sha <40-hex SHA>',
        deployUsage(),
      );
    }
    await cancelRemoteRelease({ config, sha: GitShaSchema.parse(args[2]) });
    return null;
  }
  /*
   * Finishing a release, not making one: the release that serves is proven and
   * recorded as serving. This is the step the engine names after a command
   * that activated and then failed its verification.
   */
  if (args[0] === 'verify') {
    if (args.length !== 1)
      throw new ReleaseUsageError('deploy verify takes no arguments', deployUsage());
    const verification = await verifyServingRelease({ config });
    console.log(JSON.stringify(verification));
    if (verification.status !== 'verified') process.exitCode = 1;
    return null;
  }
  /*
   * Collecting, not releasing: the node reclaims what it holds beyond its
   * retention with this checkout's engine, without waiting for a release.
   */
  if (args[0] === 'gc') {
    if (args.length !== 1)
      throw new ReleaseUsageError('deploy gc takes no arguments', deployUsage());
    const collection = await collectServingGarbage({ config });
    console.log(JSON.stringify(collection));
    if (collection.status !== 'collected') process.exitCode = 1;
    return null;
  }
  const request = parseDeployRequest(args, config.transport?.default ?? 'direct');
  const invocationId = request.invocationId ?? randomUUID();
  const invocationRequest: DeployRequest & { invocationId: string } = {
    ...request,
    mode: request.rollbackSha ? 'direct' : request.mode,
    invocationId,
  };
  /*
   * A maintenance command, not a release: it produces no candidate, no
   * receipt and no result — its evidence is the verified realigned SHA it
   * prints, and a mismatch throws.
   */
  if (request.repairHistory) {
    await repairProjectHistory(config, request.mode === 'local' ? 'local' : 'direct');
    return null;
  }
  if (request.reanchorHistory) {
    await reanchorEquivalentProductionHistory(
      config,
      request.mode === 'local' ? 'local' : 'direct',
      request.reanchorHistory,
    );
    return null;
  }
  const progress = new ReleaseProgress(
    request.progressFile ??
      (await defaultReleaseProgressFile(config.projectRoot, invocationId)),
    invocationId,
    request.rollbackSha && request.json ? { write: console.error } : undefined,
  );
  if (!request.progressFile) await pruneReleaseProgress(path.dirname(progress.file));
  try {
    const run = () =>
      withReleaseProgress(progress, () =>
        release(config, invocationRequest, observer, progress),
      );
    if (!request.rollbackSha) return await run();
    return await withRollbackProgressLock(progress.file, async () => {
      if (Bun.file(progress.file).size > 0) {
        console.error(
          `rollback-progress-already-exists: ${progress.file}. Read the original invocation with deploy result.`,
        );
        process.exitCode = 1;
        return null;
      }
      return request.json ? withDiagnosticCommandOutput(run) : run();
    });
  } finally {
    progress.dispose();
  }
}

function withRollbackProgressLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  return withKernelFileLock(file, action, undefined, STAGE_QUERY_TIMEOUT_MS, {
    trace: false,
    preserveExisting: true,
  });
}

/** A deploy or rollback, reported to its attempt's progress stream from the first line to the last. */
async function release(
  config: ReleaseDeployConfig,
  request: DeployRequest & { invocationId: string },
  observer: ReleaseCliObserver | undefined,
  progress: ReleaseProgress,
): Promise<ReleaseCommandResult | null> {
  const { invocationId } = request;
  progress.emit({
    kind: 'attempt.started',
    command: request.rollbackSha ? 'rollback' : 'deploy',
    transport: request.mode,
    eventsFile: progress.file,
  });
  const journal = operatorOutcomeJournal({ config, mode: request.mode });
  /* What an earlier release from this checkout could not tell its journal goes first, in order. */
  await journal.catchUp();
  /*
   * Every terminal result leaves through here: the stream closes, the operator reads the verdict,
   * and only then is a release the node never saw told to its deployment's journal — bounded,
   * fail-open and said after, so a node that cannot be reached neither delays the reason nor
   * changes it. A release that succeeded delivers what is still owed, which is how a refusal before
   * a deployment's first release reaches the journal once there is a release to carry it.
   */
  const report = async (
    result: ReleaseCommandResult,
    print: (line: string) => void,
    cause?: unknown,
  ): Promise<ReleaseCommandResult> => {
    const finished = finishReleaseProgress(progress, result);
    if (!request.json) print(formatReleaseResult(result));
    const recorded = await journal.record(result, finished);
    if (request.json) print(JSON.stringify(recorded));
    else for (const line of describeJournalRecord(recorded)) print(line);
    if (cause !== undefined)
      console.error(cause instanceof Error ? cause.message : String(cause));
    if (request.resultFile) {
      const body = `${JSON.stringify(recorded)}\n`;
      if (request.rollbackSha) {
        const destination = path.resolve(request.resultFile);
        await mkdirExactMode(path.dirname(destination), { mode: 0o750, recursive: true });
        await writeFileAtomic(destination, body, { mode: 0o600 });
      } else await Bun.write(request.resultFile, body);
    }
    if (recorded.status === 'succeeded') await journal.catchUp();
    return recorded;
  };
  const startedAt = new Date();
  let deploymentRequest = request;
  try {
    if (!request.rollbackSha) assertSingleCommandDeployConfig(config);
    /*
     * The release is named before the node gates it: the tag a calendar unit needs, and the next
     * number when its delivery changed, are taken here instead of refusing the deploy for them,
     * once the consumer's own gate attestation proves the commit they name.
     */
    const productRelease = config.project.productRelease;
    if (productRelease && !request.rollbackSha && !request.dirty) {
      const naming = await prepareDeploymentCandidate(config, request);
      deploymentRequest = {
        ...request,
        expectedSourceSha: naming.sha,
        ...(request.mode === 'actions' &&
        !request.forceFull &&
        !request.components &&
        naming.components.length
          ? { components: naming.components }
          : {}),
      };
      progress.emit({
        kind: 'release.named',
        tag: naming.tag,
        version: naming.version,
        naming: naming.status,
      });
    } else if (!request.rollbackSha && !request.dirty) {
      await assertReleaseConfigurationCommitted({
        projectRoot: config.projectRoot,
        runnerEntrypoint: config.runnerEntrypoint,
      });
      await resolveRequestedPlan(config, {
        mode: request.mode,
        forceFull: request.forceFull,
        components: request.components,
        contentOverwriteScopes: request.contentOverwriteScopes,
        dirty: false,
      });
    }
  } catch (error) {
    const failure = failedReleaseResult({
      command: request.rollbackSha ? 'rollback' : 'deploy',
      sha: request.rollbackSha ?? (await currentHead(config.projectRoot)),
      transport: request.mode,
      startedAt,
      error,
      invocationId,
      observation: resolveReleaseObservationIdentity(config.project),
      targetBindingStrategy: config.project.processActivation.targetBindingStrategy,
    });
    process.exitCode = 1;
    const reported = await report(
      failure,
      request.rollbackSha && request.json ? console.log : console.error,
    );
    await notifyTerminalObserver(observer, reported);
    return reported;
  }
  if (!request.rollbackSha && (request.mode === 'direct' || request.mode === 'actions')) {
    await runMirrorSync(config).catch((error: unknown) => {
      console.error(`⚠ mirror reconciliation deferred: ${String(error)}`);
    });
  }
  /*
   * The mirror reflects only operator-driven releases: a dispatched run is
   * already its own GitHub surface, and a node-local publication runs where no `gh`
   * exists. Every mirror call is fail-open and outside the measured path.
   */
  const mirror = createReleaseMirror({
    config,
    active: request.mode === 'direct' && !request.rollbackSha,
    invocationId,
  });
  let mirrorOutcome: MirrorOutcome | null = null;
  /*
   * The transition is told for a release this operator drives against the
   * node; what served before the run is the half of it only this moment knows.
   */
  const concludes = request.mode === 'direct';
  const servingBefore = concludes
    ? await resolveActiveProductionSha(config).catch((error: unknown) => {
        console.error(`⚠ serving release before the run is unknown: ${String(error)}`);
        return null;
      })
    : null;
  const conclude = async (
    result: ReleaseCommandResult,
  ): Promise<ReleaseCommandResult> => {
    if (!concludes) {
      await notifyTerminalObserver(observer, result);
      return result;
    }
    return ReleaseCommandResultSchema.parse(
      await concludeReleaseTransition({
        config,
        result,
        servingBefore,
        ...(observer?.terminal
          ? {
              terminal: (terminal, transition) =>
                observer.terminal?.(terminal, transition),
            }
          : {}),
      }),
    );
  };
  let plannedSourceSha: string | null = null;
  let result: ReleaseCommandResult;
  let cause: unknown;
  try {
    result = request.rollbackSha
      ? await rollbackProject(config, request.rollbackSha, undefined, invocationId)
      : await deployProject(config, deploymentRequest, undefined, {
          started: (release) => {
            plannedSourceSha = release.sha;
            mirror.started(release);
          },
        });
    mirrorOutcome = await mirror.finish(result);
    if (request.mode === 'local') await writeMirrorIntent(config, result);
    result = ReleaseCommandResultSchema.parse({ ...result, mirror: mirrorOutcome });
  } catch (error) {
    if (error instanceof RollbackOutcomeUnavailable) {
      process.exitCode = 1;
      console.error(error.message);
      return null;
    }
    mirrorOutcome = await mirror.finish(null, error);
    const correlatedSha =
      error instanceof ReleaseInvocationFailure ? error.sourceShaFor(invocationId) : null;
    const sha =
      correlatedSha ??
      plannedSourceSha ??
      deploymentRequest.expectedSourceSha ??
      (await currentHead(config.projectRoot));
    result = failedReleaseResult({
      command: request.rollbackSha ? 'rollback' : 'deploy',
      sha: request.rollbackSha ?? sha,
      transport: request.mode,
      startedAt,
      error,
      mirror: mirrorOutcome,
      invocationId,
      observation: resolveReleaseObservationIdentity(config.project),
      targetBindingStrategy: config.project.processActivation.targetBindingStrategy,
    });
    cause = error;
  }
  if (result.status === 'failed' || result.status === 'rejected') process.exitCode = 1;
  const print =
    cause === undefined || (request.rollbackSha && request.json)
      ? console.log
      : console.error;
  return report(await conclude(result), print, cause);
}
