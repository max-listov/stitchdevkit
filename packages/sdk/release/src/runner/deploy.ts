import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { GitShaSchema } from '../../../src/index.ts';
import type { ReleaseTransition } from '../../../src/release-transition.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { runPrepareCandidateCli } from '../deployment/candidate.ts';
import { runDeploymentInstallCli } from '../deployment/install-cli.ts';
import { STAGE_QUERY_TIMEOUT_MS } from '../engine/command.ts';
import { withDiagnosticCommandOutput } from '../engine/command-output.ts';
import { finishReleaseProgressFromAttempt } from '../progress/attempt-finished.ts';
import {
  defaultReleaseProgressFile,
  pruneReleaseProgress,
} from '../progress/progress-location.ts';
import { ReleaseProgress, withReleaseProgress } from '../progress/progress-stream.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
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
import { runMirrorSync } from '../transports/mirror-sync.ts';
import { cancelRemoteRelease } from '../transports/release-control.ts';
import type { ReleaseTerminalObserverContext } from '../transports/release-transition-conclude.ts';
import {
  reanchorEquivalentProductionHistory,
  repairProjectHistory,
} from '../transports/repair.ts';
import {
  type DeployRequest,
  deployUsage,
  parseDeployRequest,
} from '../transports/schemas.ts';
import { collectServingGarbage } from '../transports/serving-gc.ts';
import { verifyServingRelease } from '../transports/verify.ts';
import { runPlanCli, runPrewarmCli } from './deploy-plan-cli.ts';
import { executeDeployRelease } from './deploy-release.ts';
import { ReleaseUsageError } from './release-usage-error.ts';
import { parseDatabaseMaintenanceRecoveryArguments } from './runner-database-maintenance-recovery.ts';
import { parseDeploymentReservationRecoveryArguments } from './runner-deployment-reservation-recovery.ts';

export interface ReleaseCliObserver {
  /**
   * Called once with the exact terminal result, its transition (when run directly
   * against the node), and the deployment context. Fail-open: a failure is recorded
   * in the result's `observers.hook`, never raised.
   */
  terminal?(
    result: ReleaseCommandResult,
    transition: ReleaseTransition | null,
    context: ReleaseTerminalObserverContext,
  ): void | Promise<void>;
}

export async function runDeployCli(
  config: ReleaseDeployConfig,
  args: string[],
  observer?: ReleaseCliObserver,
  options?: { suppressOutput?: boolean },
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
    if (verification.status !== 'verified') {
      const detail = (verification.failureDetail ?? 'unknown failure')
        .replace(/\s+/g, ' ')
        .trim();
      console.error(
        `✗ deploy verify failed (${verification.sha.slice(0, 7)}): ${detail}`,
      );
      process.exitCode = 1;
    }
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
    request.json || options?.suppressOutput ? { write: console.error } : undefined,
  );
  if (!request.progressFile) await pruneReleaseProgress(path.dirname(progress.file));
  try {
    const run = () =>
      withReleaseProgress(progress, () =>
        executeDeployRelease(config, invocationRequest, observer, progress, options),
      );
    if (!request.rollbackSha) {
      return await (request.json || options?.suppressOutput
        ? withDiagnosticCommandOutput(run)
        : run());
    }
    return await withRollbackProgressLock(progress.file, async () => {
      if (Bun.file(progress.file).size > 0) {
        console.error(
          `rollback-progress-already-exists: ${progress.file}. Read the original invocation with deploy result.`,
        );
        process.exitCode = 1;
        return null;
      }
      return request.json || options?.suppressOutput
        ? withDiagnosticCommandOutput(run)
        : run();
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
