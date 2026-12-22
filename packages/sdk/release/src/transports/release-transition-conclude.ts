import type { ReleaseTransition } from '../../../src/release-transition.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type {
  ReleaseCommandResult,
  ReleaseObserverOutcome,
} from '../release/result-schema.ts';
import { buildReleaseTransition } from '../release/transition-build.ts';
import { readReleasePublicSummary } from './release-public-summary.ts';
import {
  deliverReleaseTransition,
  readNodeProductVersions,
} from './release-transition-delivery.ts';
import { bindRemoteDeploymentRuntime, resolveActiveProductionSha } from './repository.ts';

/** Deployment context delivered alongside a terminal release result. */
export interface ReleaseTerminalObserverContext {
  readonly environment: string;
  readonly deploymentId: string;
}

/** Resolves the deployment context handed to a terminal observer from config or result observation. */
export function terminalObserverContext(
  config: ReleaseDeployConfig,
  result: ReleaseCommandResult,
): ReleaseTerminalObserverContext {
  const identity =
    resolveReleaseObservationIdentity(config.project) ?? result.observation;
  return {
    environment: identity?.environment ?? 'production',
    deploymentId: identity?.deploymentId ?? 'primary',
  };
}

/** What an operator's release hook receives: the raw result, its transition, and the deployment context. */
type ReleaseTerminalObserver = (
  result: ReleaseCommandResult,
  transition: ReleaseTransition | null,
  context: ReleaseTerminalObserverContext,
) => void | Promise<void>;

/**
 * Turn a finished release into its transition, deliver it where the project
 * declared, hand it to the project's hook, and record how each of those went.
 *
 * Every part is fail-open — the release is already decided — but none of them
 * is silent any more: a hook that threw used to leave one line on the
 * operator's console and nothing in the result, so nobody could learn that
 * the notification never went out. The outcomes now travel in the result.
 */
export async function concludeReleaseTransition(input: {
  config: ReleaseDeployConfig;
  result: ReleaseCommandResult;
  servingBefore: string | null;
  terminal?: ReleaseTerminalObserver;
  executables?: { ssh?: string };
  now?: () => Date;
}): Promise<ReleaseCommandResult> {
  const { result } = input;
  let config = input.config;
  let transition: ReleaseTransition | null = null;
  let gathering: string | null = null;
  try {
    if (!config.project.runtimeRoot && resolveReleaseObservationIdentity(config.project))
      config = await bindRemoteDeploymentRuntime(config, input.executables?.ssh ?? 'ssh');
    const [servingAfter, versions, summary] = await Promise.all([
      result.rollback
        ? result.rollback.currentSha
        : resolveActiveProductionSha(config, input.executables?.ssh),
      readNodeProductVersions({ config, executables: input.executables ?? {} }),
      readReleasePublicSummary({
        config,
        sha: result.sha,
        command: result.command === 'rollback' ? 'rollback' : 'deploy',
        snapshot: result.snapshot !== null,
        sourceKnown:
          !['failed', 'rejected'].includes(result.status) ||
          result.attemptId != null ||
          (result.launch?.sha === result.sha &&
            result.launch.invocationId === result.invocationId),
      }),
    ]);
    const processBeforeSha: Record<string, string> = {};
    for (const [process, snapshot] of Object.entries(
      result.processActivation?.before ?? {},
    )) {
      if (snapshot?.releaseSha) processBeforeSha[process] = snapshot.releaseSha;
    }
    transition = buildReleaseTransition({
      invocationId: result.invocationId ?? result.runId ?? result.sha,
      command: result.command === 'rollback' ? 'rollback' : 'deploy',
      status: result.status,
      sha: result.sha,
      failedStage: result.failure?.stage ?? null,
      summary,
      serviceAvailability: result.serviceAvailability,
      processActions: result.processActions,
      processBeforeSha,
      processAfterSha: Object.fromEntries(
        Object.entries(result.processActivation?.after ?? {}).flatMap(
          ([name, snapshot]) =>
            snapshot?.releaseSha ? [[name, snapshot.releaseSha]] : [],
        ),
      ),
      activationKnownAbsent: activationDidNotStart(result),
      activationObserved:
        result.rollback?.verification.status === 'failed' ||
        result.rollback?.verification.status === 'verified',
      recovery: result.recovery,
      components: config.componentGraph?.components ?? [],
      servingBefore: result.rollback ? result.rollback.previousSha : input.servingBefore,
      servingAfter,
      versionOf: (sha) => (sha ? (versions.get(sha) ?? null) : null),
      at: (input.now ?? (() => new Date()))(),
    });
  } catch (error) {
    gathering = `release-transition-unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }

  let delivery: ReleaseObserverOutcome = { status: 'not-declared', detail: null };
  const directory = config.releaseTransition?.stateDirectory;
  if (directory) {
    if (!transition) {
      delivery = { status: 'failed', detail: gathering };
    } else {
      try {
        const delivered = await deliverReleaseTransition({
          config,
          directory,
          transition,
          executables: input.executables ?? {},
        });
        delivery = { status: delivered.status, detail: delivered.path };
      } catch (error) {
        delivery = {
          status: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  let hook: ReleaseObserverOutcome = { status: 'not-declared', detail: null };
  if (input.terminal) {
    const context = terminalObserverContext(config, result);
    try {
      await input.terminal(result, transition, context);
      hook = { status: 'delivered', detail: null };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`⚠ terminal release observer failed: ${detail}`);
      hook = { status: 'failed', detail };
    }
  }
  return {
    ...result,
    transition,
    observers: { transition: delivery, hook },
  };
}

/** Absence of observation is not proof: use the correlated launch or terminal route. */
function activationDidNotStart(result: ReleaseCommandResult): boolean {
  if (result.processActivation) return false;
  const launch = result.launch;
  if (
    launch &&
    launch.invocationId === result.invocationId &&
    launch.sha === result.sha &&
    launch.state === 'launcher-not-invoked'
  )
    return true;
  if (!result.attemptId || !result.failure?.stage || !result.plannedStages) return false;
  const activation = result.plannedStages.indexOf('activate');
  const failure = result.plannedStages.indexOf(result.failure.stage);
  return (
    activation >= 0 &&
    failure >= 0 &&
    failure < activation &&
    result.stages.every((stage) => {
      // The finalizer records cleanup after an early failure too; it is not activation.
      if (stage.id === 'cleanup') return true;
      const position = result.plannedStages?.indexOf(stage.id);
      return position !== undefined && position >= 0 && position < activation;
    })
  );
}
