import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { assertNoConsumerDevDeliveryForRelease } from '../../../src/consumer-dev-delivery.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import {
  assertSingleCommandDeployConfig,
  type ReleaseDeployConfig,
} from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { prepareDeploymentCandidate } from '../deployment/candidate.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { finishReleaseProgress } from '../progress/attempt-finished.ts';
import type { ReleaseProgress } from '../progress/progress-stream.ts';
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
import { ReleaseInvocationFailure } from '../transports/invocation-failure.ts';
import { keepLaunchedRelease } from '../transports/launched-release.ts';
import { createReleaseMirror } from '../transports/mirror.ts';
import { writeMirrorIntent } from '../transports/mirror-intent.ts';
import { runMirrorSync } from '../transports/mirror-sync.ts';
import { operatorOutcomeJournal } from '../transports/operator-outcome-journal.ts';
import {
  concludeReleaseTransition,
  terminalObserverContext,
} from '../transports/release-transition-conclude.ts';
import { resolveActiveProductionSha } from '../transports/repository.ts';
import { RollbackOutcomeUnavailable, rollbackProject } from '../transports/rollback.ts';
import type { DeployRequest } from '../transports/schemas.ts';
import { deployProject, resolveRequestedPlan } from './auto-deploy.ts';
import type { ReleaseCliObserver } from './deploy.ts';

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
  config: ReleaseDeployConfig,
  result: ReleaseCommandResult,
): Promise<void> {
  try {
    await observer?.terminal?.(result, null, terminalObserverContext(config, result));
  } catch (error) {
    console.error(`⚠ terminal release observer failed: ${String(error)}`);
  }
}

/** A deploy or rollback, reported to its attempt's progress stream from the first line to the last. */
export async function executeDeployRelease(
  config: ReleaseDeployConfig,
  request: DeployRequest & { invocationId: string },
  observer: ReleaseCliObserver | undefined,
  progress: ReleaseProgress,
  options?: { suppressOutput?: boolean },
): Promise<ReleaseCommandResult | null> {
  const { invocationId } = request;
  const actor = await resolveActorAsync(
    request.actor ? { explicit: request.actor } : undefined,
  );
  progress.emit({
    kind: 'attempt.started',
    command: request.rollbackSha ? 'rollback' : 'deploy',
    transport: request.mode,
    eventsFile: progress.file,
  });
  const startedAt = new Date();
  /* This machine keeps the release too, under its number, whatever becomes of the way to its node. */
  const launched = keepLaunchedRelease({
    config,
    mode: request.mode,
    command: request.rollbackSha ? 'rollback' : 'deploy',
    invocationId,
    sha: async () => request.rollbackSha ?? (await currentHead(config.projectRoot)),
    actor,
    startedAt,
    progress,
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
    if (!request.json && !options?.suppressOutput) print(formatReleaseResult(result));
    const recorded = await journal.record(result, finished);
    if (!options?.suppressOutput) {
      if (request.json) print(JSON.stringify(recorded));
      else for (const line of describeJournalRecord(recorded)) print(line);
      if (cause !== undefined)
        console.error(cause instanceof Error ? cause.message : String(cause));
    }
    if (request.resultFile) {
      const body = `${JSON.stringify(recorded)}\n`;
      if (request.rollbackSha) {
        const destination = path.resolve(request.resultFile);
        await mkdirExactMode(path.dirname(destination), { mode: 0o750, recursive: true });
        await writeFileAtomic(destination, body, { mode: 0o600 });
      } else await Bun.write(request.resultFile, body);
    }
    if (recorded.status === 'succeeded') await journal.catchUp();
    /* Last, when the node has been told a refusal it never saw: it answers for that one as well. */
    await launched.finish(recorded, cause);
    return recorded;
  };
  let deploymentRequest = { ...request, actor };
  try {
    if (!request.rollbackSha) {
      await assertNoConsumerDevDeliveryForRelease(config.projectRoot);
      assertSingleCommandDeployConfig(config);
    }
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
        actor,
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
        ...(naming.carriedNotesFrom ? { carriedNotesFrom: naming.carriedNotesFrom } : {}),
      });
    } else if (!request.rollbackSha && !request.dirty) {
      await assertReleaseConfigurationCommitted({ runner: config });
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
      actor,
      observation: resolveReleaseObservationIdentity(config.project),
      targetBindingStrategy: config.project.processActivation.targetBindingStrategy,
    });
    process.exitCode = 1;
    const reported = await report(
      failure,
      request.rollbackSha && request.json ? console.log : console.error,
    );
    await notifyTerminalObserver(observer, config, reported);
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
      await notifyTerminalObserver(observer, config, result);
      return result;
    }
    return ReleaseCommandResultSchema.parse(
      await concludeReleaseTransition({
        config,
        result,
        servingBefore,
        ...(observer?.terminal
          ? {
              terminal: (terminal, transition, context) =>
                observer.terminal?.(terminal, transition, context),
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
      ? await rollbackProject(config, request.rollbackSha, undefined, invocationId, actor)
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
      await launched.finish(null, error);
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
      actor,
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
