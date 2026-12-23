import { resolveActorAsync } from '../actor/resolve.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../release/result-schema.ts';
import { concludeReleaseTransition } from '../transports/release-transition-conclude.ts';
import { executeVerifyServingRelease } from '../transports/verify.ts';
import type { ReleaseCliObserver } from './deploy.ts';

/**
 * Prove the serving release via `verify` and, when verified, conclude its release transition and
 * notify the project's terminal observer (`deployObserver.terminal`) as well as any declared
 * `releaseTransition.stateDirectory`. Failed verifications report the failure and never emit a
 * false green transition.
 */
export async function runDeployVerify(input: {
  readonly config: ReleaseDeployConfig;
  readonly observer?: ReleaseCliObserver | undefined;
  readonly suppressOutput?: boolean | undefined;
  readonly executables?: { ssh?: string; scp?: string } | undefined;
  readonly now?: (() => Date) | undefined;
}): Promise<ReleaseCommandResult | null> {
  const { config, observer } = input;
  const execution = await executeVerifyServingRelease({
    config,
    ...(input.executables ? { executables: input.executables } : {}),
  });
  const { verification, invocationId, startedAt, finishedAt, attempt } = execution;
  if (!input.suppressOutput) console.log(JSON.stringify(verification));
  if (verification.status !== 'verified') {
    const detail = (verification.failureDetail ?? 'unknown failure')
      .replace(/\s+/g, ' ')
      .trim();
    console.error(`✗ deploy verify failed (${verification.sha.slice(0, 7)}): ${detail}`);
    process.exitCode = 1;
    return null;
  }

  const actor = await resolveActorAsync();
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  const stages: ReleaseCommandResult['stages'] =
    attempt?.stages.length === 1 && attempt.stages[0]?.id === 'verify'
      ? attempt.stages
      : [
          {
            id: 'verify',
            startedAt,
            finishedAt,
            durationMs,
            operations: [],
            commandWaitMs: 0,
            unaccountedMs: durationMs,
          },
        ];
  const result = ReleaseCommandResultSchema.parse({
    schemaVersion: 4,
    command: 'deploy',
    status: 'succeeded',
    sha: verification.sha,
    previousSha: attempt?.previousSha ?? null,
    transport: 'direct',
    runId: null,
    invocationId,
    actor,
    observation:
      attempt?.observation ?? resolveReleaseObservationIdentity(config.project),
    startedAt,
    finishedAt,
    durationMs,
    orchestration: [],
    unattributedOrchestration: [],
    plannedStages: ['verify'],
    stages,
    cleanup: null,
    freshVerification: {
      sha: verification.sha,
      startedAt,
      finishedAt,
      durationMs,
    },
    verificationOperations: [],
    activationOperations: [],
    plan: attempt?.plan ?? null,
    database: null,
    candidate: null,
    processActions: attempt?.processActivation?.actions ?? {},
    processDecisions: attempt?.processActivation?.decisions ?? {},
    processActivation: attempt?.processActivation ?? null,
    recovery: 'not-needed',
    attemptId: verification.attemptId,
    releaseIntent: attempt?.releaseIntent ?? { status: 'not-provided' },
    serviceAvailability: attempt?.availability ?? {
      status: 'not-measured',
      targetBindingStrategy: config.project.processActivation.targetBindingStrategy,
      interruptionMs: null,
    },
    publication: attempt?.publication ?? null,
    probes: {},
    reportPaths: [],
    failure: null,
    slo: null,
    mirror: null,
    snapshot: null,
    replacedPaths: [],
    invocationIndexFailure: null,
    observationFailure: null,
    workspace: null,
    slowestCommands: [],
    prepareCache: null,
    buildCaches: [],
  });
  const servingBefore = attempt ? attempt.previousSha : null;
  return ReleaseCommandResultSchema.parse(
    await concludeReleaseTransition({
      config,
      result,
      servingBefore,
      ...(input.executables?.ssh ? { executables: { ssh: input.executables.ssh } } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(observer?.terminal
        ? {
            terminal: (terminal, transition, context) =>
              observer.terminal?.(terminal, transition, context),
          }
        : {}),
    }),
  );
}
