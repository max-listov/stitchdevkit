import type { ReleaseActor } from '../../../src/release-actor.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  probeRetiredDeploymentHandoff,
  type RetiredDeploymentHandoff,
} from '../deployment/retired-handoff.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import {
  type ReleaseIntentDeclaration,
  ReleaseIntentDeclarationBodySchema,
  ReleaseIntentDeclarationSchema,
  sealReleaseIntentDeclaration,
} from '../release/intent-evidence.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
  type ReleaseOrchestrationTiming,
} from '../release/result-schema.ts';
import { unattributedOrchestrationIntervals } from '../release/slo.ts';
import { collectAutoReleaseIntent } from '../release/work-items-collect.ts';
import type { Pm2PredecessorReplacementRequestsSchema } from '../supervisor/pm2-predecessor-replacement-contract.ts';
import { getWorkflowRunDisplayName } from '../transports/actions.ts';
import { withProducedArtifact } from '../transports/producer-artifact.ts';
import { publishDeploySource } from '../transports/publication.ts';
import {
  dispatcherKnowsProductionIdentity,
  resolveLocalProductionIdentity,
  resolveProductionIdentity,
} from '../transports/repository.ts';
import {
  type DeployMode,
  type DeployRequest,
  deployPlanIntentArgument,
} from '../transports/schemas.ts';
import { assertTargetReleaseOrigin } from '../transports/target-release-origin.ts';
import { assertTargetRuntime } from '../transports/target-runtime.ts';
import {
  executeDeployTransport,
  type ReleaseDeployArtifact,
} from '../transports/transports.ts';

/**
 * Production's identity as the dispatching machine may legitimately learn it.
 *
 * `null` here means the same thing it has always meant — production carries no
 * current release — for every mode that reads. A mode that does not read never
 * reaches this answer at all: `dispatcherKnowsProductionIdentity` decides that
 * first, so "not read" and "nothing there" never arrive as the same value from
 * the same call.
 */
export async function readDispatcherProductionIdentity(
  config: ReleaseDeployConfig,
  mode: DeployMode,
  sshExecutable?: string,
) {
  if (!dispatcherKnowsProductionIdentity(mode)) return null;
  return mode === 'local'
    ? resolveLocalProductionIdentity(config)
    : resolveProductionIdentity(config, sshExecutable);
}

/**
 * What a deploy asks of its node before it publishes or sends anything: the runtime the commit
 * declares, and — when the node restores the sources itself — the DevKit release they name.
 */
export async function assertTargetReady(input: {
  config: ReleaseDeployConfig;
  mode: Exclude<DeployMode, 'actions'>;
  sha: string;
  restoresSources: boolean;
  ssh?: string;
}): Promise<void> {
  const { restoresSources, ...target } = input;
  await assertTargetRuntime(target);
  if (restoresSources) await assertTargetReleaseOrigin(target);
}

export async function executeNoOpDeploy(input: {
  config: ReleaseDeployConfig;
  targetSha: string;
  mode: DeployMode;
  invocationId: string;
  actor?: ReleaseActor;
  startedAt: Date;
  orchestration: ReleaseOrchestrationTiming[];
  plan: ComponentReleasePlan;
  snapshot: { baseSha: string; parentSha: string; branch: string } | null;
  predecessorReplacements:
    | ReturnType<typeof Pm2PredecessorReplacementRequestsSchema.parse>
    | undefined;
}): Promise<ReleaseCommandResult> {
  if (input.predecessorReplacements)
    throw new Error('A no-op deploy cannot use predecessor replacements');
  const publication = await publishDeploySource({
    config: input.config,
    sha: input.targetSha,
    mode: input.mode,
    snapshot: input.snapshot !== null,
  });
  const finishedAt = new Date();
  return ReleaseCommandResultSchema.parse({
    schemaVersion: 4,
    command: 'no-op',
    status: 'no-op',
    sha: input.targetSha,
    transport: input.mode,
    runId: null,
    invocationId: input.invocationId,
    ...(input.actor ? { actor: input.actor } : {}),
    observation: resolveReleaseObservationIdentity(input.config.project),
    startedAt: input.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - input.startedAt.getTime(),
    orchestration: input.orchestration,
    unattributedOrchestration: unattributedOrchestrationIntervals({
      startedAt: input.startedAt,
      finishedAt,
      orchestration: input.orchestration,
    }),
    plannedStages: [],
    stages: [],
    /* A no-op ran no cleanup and no fresh verification; absent, not zeroed. */
    cleanup: null,
    freshVerification: null,
    verificationOperations: [],
    activationOperations: [],
    plan: input.plan,
    candidate: null,
    processActions: {},
    processDecisions: {},
    processActivation: null,
    serviceAvailability: {
      status: 'not-measured',
      targetBindingStrategy: input.config.project.processActivation.targetBindingStrategy,
      interruptionMs: null,
    },
    publication,
    probes: {},
    reportPaths: [],
    slo: null,
    buildCaches: [],
    snapshot: input.snapshot,
    failure: null,
  });
}

async function resolveDeployRetiredHandoff(input: {
  config: ReleaseDeployConfig;
  mode: DeployMode;
  activeSha: string | null;
  snapshot: { baseSha: string; parentSha: string; branch: string } | null | undefined;
  artifact: ReleaseDeployArtifact | undefined;
  ssh?: string;
}): Promise<RetiredDeploymentHandoff | null> {
  if (
    input.activeSha !== null ||
    !dispatcherKnowsProductionIdentity(input.mode) ||
    input.snapshot ||
    input.artifact
  ) {
    return null;
  }
  const identity = resolveReleaseObservationIdentity(input.config.project);
  if (!identity) return null;
  const runtimeRoot = input.config.project.runtimeRoot
    ? releaseRuntimeRoot(input.config.project)
    : null;
  if (!runtimeRoot) return null;
  if (input.mode === 'local') {
    return probeRetiredDeploymentHandoff({
      identity,
      runtimeRoot,
      target: { mode: 'local' },
    });
  }
  return probeRetiredDeploymentHandoff({
    identity,
    runtimeRoot,
    target: {
      mode: 'ssh',
      sshHost: input.config.project.sshHost,
      ...(input.config.project.sshAgent
        ? { sshAgent: input.config.project.sshAgent }
        : {}),
      ...(input.ssh ? { remoteCommand: input.ssh } : {}),
    },
  });
}

export async function dispatchDeployTransport(input: {
  config: ReleaseDeployConfig;
  producerBuilds: boolean;
  artifact: ReleaseDeployArtifact | undefined;
  invocationId: string;
  actor?: ReleaseActor;
  sha: string;
  activeSha: string | null;
  lineageAnchorSha: string | undefined;
  plan: ComponentReleasePlan;
  request: DeployRequest;
  startedAt: Date;
  orchestration: ReleaseOrchestrationTiming[];
  releaseIntent: ReleaseIntentDeclaration | undefined;
  predecessorReplacements:
    | ReturnType<typeof Pm2PredecessorReplacementRequestsSchema.parse>
    | undefined;
  replacedPaths: string[];
  snapshot: { baseSha: string; parentSha: string; branch: string } | null | undefined;
  executables: { ssh?: string; scp?: string; gh?: string } | undefined;
}): Promise<ReleaseCommandResult> {
  const retiredHandoff = await resolveDeployRetiredHandoff({
    config: input.config,
    mode: input.request.mode,
    activeSha: input.activeSha,
    snapshot: input.snapshot,
    artifact: input.artifact,
    ...(input.executables?.ssh ? { ssh: input.executables.ssh } : {}),
  });
  const transport = (carried: ReleaseDeployArtifact | undefined) =>
    executeDeployTransport({
      config: input.config,
      invocationId: input.invocationId,
      ...(input.actor ? { actor: input.actor } : {}),
      sha: input.sha,
      activeSha: input.activeSha,
      lineageAnchorSha: input.lineageAnchorSha,
      plan: input.plan,
      mode: input.request.mode,
      startedAt: input.startedAt,
      orchestration: input.orchestration,
      planIntent: deployPlanIntentArgument(input.request),
      releaseIntent: input.releaseIntent,
      ...(input.predecessorReplacements
        ? { predecessorReplacements: input.predecessorReplacements }
        : {}),
      replacedPaths: input.replacedPaths,
      ...(input.snapshot ? { snapshot: input.snapshot } : {}),
      ...(input.request.gateEvidencePath
        ? { gateEvidencePath: input.request.gateEvidencePath }
        : {}),
      ...(input.executables ? { executables: input.executables } : {}),
      ...(carried ? { artifact: carried } : {}),
      ...(retiredHandoff ? { retiredHandoff } : {}),
    });
  return input.producerBuilds
    ? withProducedArtifact(
        {
          config: input.config,
          sha: input.sha,
          plan: input.plan,
          ...(retiredHandoff ? { retiredHandoff } : {}),
        },
        transport,
      )
    : transport(input.artifact);
}

export function withOneShotRetiredAddresses(
  config: ReleaseDeployConfig,
  retiredAddresses: readonly string[] | undefined,
): ReleaseDeployConfig {
  if (!retiredAddresses || retiredAddresses.length === 0) return config;
  if (!config.siteAddresses) {
    throw new Error(
      'site-retire-address-requires-static-site: --retire-address applies only to static-site releases',
    );
  }
  const mergedRetired = [
    ...new Set([...config.siteAddresses.retiredAddresses, ...retiredAddresses]),
  ].sort();
  console.log(`→ one-shot retired site address(es): ${retiredAddresses.join(', ')}`);
  return {
    ...config,
    siteAddresses: { retiredAddresses: mergedRetired },
  };
}

export async function readReleaseIntent(
  filePath: string,
): Promise<ReleaseIntentDeclaration> {
  const raw = await Bun.file(filePath).json();
  const sealed = ReleaseIntentDeclarationSchema.safeParse(raw);
  if (sealed.success) return sealed.data;
  return sealReleaseIntentDeclaration(ReleaseIntentDeclarationBodySchema.parse(raw));
}

async function previousProductTagSha(
  config: ReleaseDeployConfig,
  sha: string,
): Promise<string | null> {
  const unit = config.project.productRelease?.unit;
  if (!unit) return null;
  const described = await runStageCommand({
    command: 'git',
    args: [
      'describe',
      '--tags',
      '--abbrev=0',
      '--match',
      `${unit.tagPrefix}*`,
      `${sha}^`,
    ],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (described.exitCode !== 0 || described.stdout.trim().length === 0) return null;
  const resolved = await runStageCommand({
    command: 'git',
    args: ['rev-parse', `${described.stdout.trim()}^{commit}`],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const candidate = resolved.stdout.trim();
  return resolved.exitCode === 0 && /^[0-9a-f]{40}$/u.test(candidate) ? candidate : null;
}

/** Fail-open automatic closed work-item collection when the caller passed no explicit intent. */
export async function resolveAutoDeployIntent(input: {
  config: ReleaseDeployConfig;
  sha: string;
  previousSha: string | null;
}): Promise<ReleaseIntentDeclaration | undefined> {
  try {
    const previousSha =
      input.previousSha ?? (await previousProductTagSha(input.config, input.sha));
    return await collectAutoReleaseIntent({
      repositoryRoot: input.config.projectRoot,
      sha: input.sha,
      previousSha,
      projectId: input.config.project.id,
    });
  } catch {
    // tolerates: fail-open automatic work-item collection never stops a deployment
    return undefined;
  }
}

export async function releaseSubject(
  config: ReleaseDeployConfig,
  sha: string,
): Promise<string> {
  const subject = await runStageCommand({
    command: 'git',
    args: ['show', '-s', '--format=%s', sha],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  try {
    return getWorkflowRunDisplayName(sha, subject.stdout || sha.slice(0, 7));
  } catch {
    return sha.slice(0, 7);
  }
}
