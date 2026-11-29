import { randomUUID } from 'node:crypto';
import {
  assertSingleCommandDeployConfig,
  type ReleaseDeployConfig,
} from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { resolveDeploymentPlan } from '../deployment/plan.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { selectReleaseComponents } from '../plan/component-selection.ts';
import { sealed } from '../plan/gate-execution.ts';
import {
  isSnapshotCommit,
  pathsDivergingFromProduction,
} from '../product/production-forwardness.ts';
import { assertReleaseConfigurationCommitted } from '../release/configuration-commit.ts';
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
  ReleasePrewarmEvidenceSchema,
} from '../release/result-schema.ts';
import { unattributedOrchestrationIntervals } from '../release/slo.ts';
import { Pm2PredecessorReplacementRequestsSchema } from '../supervisor/pm2-predecessor-replacement-contract.ts';
import {
  assertExecutionModelSupported,
  readExecutionCapability,
} from '../system/execution-capability.ts';
import { getWorkflowRunDisplayName } from '../transports/actions.ts';
import { readTransportGateEvidence } from '../transports/gate-evidence.ts';
import { prewarmDeployTransport } from '../transports/local-transport.ts';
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
  DeployRequestSchema,
  deployPlanIntentArgument,
} from '../transports/schemas.ts';
import { resolveReleaseSource } from '../transports/snapshot.ts';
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
async function readDispatcherProductionIdentity(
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
async function assertTargetReady(input: {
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

export async function prewarmProject(
  config: ReleaseDeployConfig,
  request: Pick<
    DeployRequest,
    'forceFull' | 'components' | 'contentOverwriteScopes' | 'predecessorReplacementsFile'
  >,
  executables?: { ssh?: string; scp?: string },
): Promise<{ sha: string; plan: ComponentReleasePlan }> {
  if (request.predecessorReplacementsFile !== undefined)
    throw new Error('Prewarm does not accept predecessor replacements');
  const { targetSha, lineageAnchorSha, plan, snapshotBase, snapshotParent } =
    await resolveRequestedPlan(
      config,
      {
        mode: 'direct',
        forceFull: request.forceFull,
        components: request.components,
        contentOverwriteScopes: request.contentOverwriteScopes,
        dirty: false,
      },
      executables,
    );
  if (plan.kind === 'no-op') return { sha: targetSha, plan };
  await assertTargetReady({
    config,
    mode: 'direct',
    sha: targetSha,
    restoresSources: true,
    ...(executables?.ssh ? { ssh: executables.ssh } : {}),
  });
  await prewarmDeployTransport({
    config,
    sha: targetSha,
    activeSha: lineageAnchorSha,
    lineageAnchorSha: lineageAnchorSha ?? undefined,
    plan,
    ...(snapshotBase !== null && snapshotParent !== null
      ? {
          snapshot: {
            baseSha: snapshotBase,
            parentSha: snapshotParent,
            branch: config.project.branch,
          },
        }
      : {}),
    executables,
  });
  return { sha: targetSha, plan };
}

/**
 * Resolve the plan a deploy request would execute, from repository and
 * production state. Shared by the deploy itself and by the workflow's plan
 * step, so the gates a run selects and the plan its deploy executes are
 * derived by one function from one intent.
 */
export async function resolveRequestedPlan(
  config: ReleaseDeployConfig,
  request: Pick<
    DeployRequest,
    | 'mode'
    | 'forceFull'
    | 'components'
    | 'contentOverwriteScopes'
    | 'dirty'
    | 'predecessorReplacementsFile'
  >,
  executables?: { ssh?: string },
) {
  if (request.predecessorReplacementsFile !== undefined)
    throw new Error('Planning does not accept predecessor replacements');
  assertSingleCommandDeployConfig(config);
  if (config.componentGraph)
    selectReleaseComponents({
      graph: config.componentGraph,
      runtimePaths: [],
      requestedComponents: request.components,
      forceFull: request.forceFull,
    });
  const productionIdentity = await readDispatcherProductionIdentity(
    config,
    request.mode,
    executables?.ssh,
  );
  const activeSha = productionIdentity?.runtimeSha ?? null;
  const lineageAnchorSha = productionIdentity?.lineageAnchorSha ?? null;
  const source = await resolveReleaseSource(config, {
    dirty: request.dirty,
    activeProductionSha: lineageAnchorSha,
  });
  const targetSha = source.sha;
  const plan = await resolveDeploymentPlan({
    config,
    activeSha: lineageAnchorSha,
    servingComposition: productionIdentity?.servingComposition,
    servingCompositionKnown: dispatcherKnowsProductionIdentity(request.mode),
    targetSha,
    forceFull: request.forceFull,
    ...(request.components ? { requestedComponents: request.components } : {}),
    ...(request.contentOverwriteScopes
      ? { contentOverwriteScopes: request.contentOverwriteScopes }
      : {}),
  });
  if (!plan) {
    throw new Error('Single-command deploy requires a component graph');
  }
  return {
    targetSha,
    headSha: source.headSha,
    activeSha,
    lineageAnchorSha,
    /** Whether `activeSha` and `lineageAnchorSha` were read: `null` then means nothing serves. */
    productionKnown: dispatcherKnowsProductionIdentity(request.mode),
    plan,
    snapshotBase: source.snapshotBase,
    snapshotParent: source.snapshotParent,
  };
}

/**
 * Deploy one exact consumer commit through the selected transport.
 *
 * `executables` exists so the whole path — including reading which SHA
 * production currently serves — can run against a deployment-in host. Without it the
 * only entry point a consumer actually calls could not be exercised end to end,
 * and the layer that chooses the plan stayed unproven.
 */
export async function deployProject(
  config: ReleaseDeployConfig,
  inputRequest: DeployRequest,
  executables?: { ssh?: string; scp?: string; gh?: string; bash?: string },
  observer?: {
    /** Called once the plan is sealed, before any transport work. Fail-open. */
    started?(release: {
      sha: string;
      releaseName: string;
      plan: ComponentReleasePlan;
    }): void;
  },
  artifact?: ReleaseDeployArtifact,
): Promise<ReleaseCommandResult> {
  const request = DeployRequestSchema.parse(inputRequest);
  assertSingleCommandDeployConfig(config);
  /*
   * The plan below is built from the configuration this process imported, which came from the working
   * tree, while the release is the committed SHA. The command line asks this before its gates; a
   * project that calls this function itself is asked here, so no entry point releases a configuration
   * that no commit holds.
   */
  if (!request.dirty)
    await assertReleaseConfigurationCommitted({
      projectRoot: config.projectRoot,
      runnerEntrypoint: config.runnerEntrypoint,
    });
  if (artifact && (request.dirty || !['direct', 'local'].includes(request.mode)))
    throw new Error('artifact-delivery-requires-committed-direct-or-local-deploy');
  /*
   * A deploy that executes here is asked what this host can carry before the first write: the way
   * the request takes (an artifact is delivered, anything else builds here) is supported, or it is
   * refused by the code the engine would refuse with later, deep inside a stage that had already
   * taken a lock and cut a worktree. Only the `local` transport executes on this host. `direct`
   * stages the launcher over ssh on the node's host, and every other transport runs on its node,
   * which asks for itself: the dispatcher's platform says nothing about theirs.
   */
  if (request.mode === 'local')
    assertExecutionModelSupported(
      await readExecutionCapability({
        project: config.project,
        artifact: artifact?.identity,
      }),
      artifact || config.project.buildSite === 'producer'
        ? 'artifactDelivery'
        : 'sourceBuild',
    );
  if (artifact && !sealed(artifact.gates))
    throw new Error('artifact-gate-evidence-unsealed');
  const predecessorReplacements = request.predecessorReplacementsFile
    ? Pm2PredecessorReplacementRequestsSchema.parse(
        await Bun.file(request.predecessorReplacementsFile).json(),
      )
    : undefined;
  const releaseIntent = request.releaseIntentFile
    ? await readReleaseIntent(request.releaseIntentFile)
    : undefined;
  const invocationId = request.invocationId ?? randomUUID();
  const invokedAt = new Date();
  const prewarmEvidence = request.prewarmEvidencePath
    ? ReleasePrewarmEvidenceSchema.parse(
        await Bun.file(request.prewarmEvidencePath).json(),
      )
    : null;
  const gateEvidence = request.gateEvidencePath
    ? await readTransportGateEvidence(request.gateEvidencePath)
    : null;
  if (
    prewarmEvidence &&
    gateEvidence &&
    prewarmEvidence.provenance.runId !== gateEvidence.provenance.runId
  ) {
    throw new Error('Prewarm and gate evidence belong to different workflow runs');
  }
  const orchestration: ReleaseOrchestrationTiming[] = [
    ...(prewarmEvidence ? [prewarmEvidence.timing] : []),
    ...(gateEvidence ? [gateEvidence.timing] : []),
  ];
  const externalStarts = orchestration.map((timing) =>
    new Date(timing.startedAt).getTime(),
  );
  const startedAt = new Date(Math.min(invokedAt.getTime(), ...externalStarts));
  const measure = async <T>(
    id: ReleaseOrchestrationTiming['id'],
    action: () => Promise<T>,
  ): Promise<T> => {
    const stageStartedAt = new Date();
    try {
      return await action();
    } finally {
      const stageFinishedAt = new Date();
      orchestration.push({
        id,
        startedAt: stageStartedAt.toISOString(),
        finishedAt: stageFinishedAt.toISOString(),
        durationMs: stageFinishedAt.getTime() - stageStartedAt.getTime(),
      });
    }
  };
  const { source, activeSha, lineageAnchorSha, servingComposition } = await measure(
    'repository',
    async () => {
      const productionIdentity = await readDispatcherProductionIdentity(
        config,
        request.mode,
        executables?.ssh,
      );
      const activeSha = productionIdentity?.runtimeSha ?? null;
      const lineageAnchorSha = productionIdentity?.lineageAnchorSha ?? null;
      const source = await resolveReleaseSource(config, {
        dirty: request.dirty,
        activeProductionSha: lineageAnchorSha,
      });
      return {
        source,
        activeSha,
        lineageAnchorSha,
        servingComposition: productionIdentity?.servingComposition,
      };
    },
  );
  const targetSha = source.sha;
  if (request.expectedSourceSha !== undefined && targetSha !== request.expectedSourceSha)
    throw new Error(
      `product-candidate-source-moved: named ${request.expectedSourceSha}, resolved ${targetSha}`,
    );
  if (artifact && artifact.identity.release.sha !== targetSha)
    throw new Error('artifact-delivery-source-identity-mismatch');
  if (
    predecessorReplacements?.some(
      (replacement) =>
        replacement.candidateSha !== targetSha || replacement.sha === targetSha,
    )
  )
    throw new Error('Predecessor replacement grants must name this exact forward SHA');
  if (prewarmEvidence && prewarmEvidence.sha !== targetSha) {
    throw new Error(
      `Prewarm evidence is for ${prewarmEvidence.sha}, deploy is ${targetSha}`,
    );
  }
  if (gateEvidence && gateEvidence.sha !== targetSha) {
    throw new Error(`Gate evidence is for ${gateEvidence.sha}, deploy is ${targetSha}`);
  }
  if ((source.snapshotBase === null) !== (source.snapshotParent === null)) {
    throw new Error('Snapshot source provenance is incomplete');
  }
  const snapshot =
    source.snapshotBase === null || source.snapshotParent === null
      ? null
      : {
          baseSha: source.snapshotBase,
          parentSha: source.snapshotParent,
          branch: config.project.branch,
        };
  const plan = await measure('plan', () =>
    resolveDeploymentPlan({
      config,
      activeSha: lineageAnchorSha,
      servingComposition,
      targetSha,
      servingCompositionKnown: dispatcherKnowsProductionIdentity(request.mode),
      forceFull: request.forceFull,
      ...(request.components ? { requestedComponents: request.components } : {}),
      ...(request.contentOverwriteScopes
        ? { contentOverwriteScopes: request.contentOverwriteScopes }
        : {}),
    }),
  );
  if (!plan) {
    throw new Error('Single-command deploy requires a component graph');
  }
  /*
   * What moves, named before it moves. A publication returning from a workspace snapshot
   * replaces bytes production is serving right now, and no check can tell a
   * deliberate replacement from an accidental revert — refusing on that
   * comparison would refuse almost every correct return. Showing it is the
   * guard the operator can actually act on.
   */
  const replacedPaths =
    activeSha !== null &&
    activeSha !== targetSha &&
    plan.kind !== 'no-op' &&
    (await isSnapshotCommit({ repositoryRoot: config.projectRoot, sha: activeSha }))
      ? await pathsDivergingFromProduction({
          repositoryRoot: config.projectRoot,
          activeSha,
          targetSha,
        })
      : [];
  if (replacedPaths.length > 0) {
    console.log(
      `→ returns from a hot snapshot, replacing ${replacedPaths.length} path(s) production is serving`,
    );
  }
  if (activeSha !== targetSha && plan.kind !== 'no-op') {
    const subject = await releaseSubject(config, targetSha);
    observer?.started?.({
      sha: targetSha,
      releaseName: subject,
      plan,
    });
  }
  if (plan.kind === 'no-op') {
    if (predecessorReplacements)
      throw new Error('A no-op deploy cannot use predecessor replacements');
    const publication = await publishDeploySource({
      config,
      sha: targetSha,
      mode: request.mode,
      snapshot: snapshot !== null,
    });
    const finishedAt = new Date();
    return ReleaseCommandResultSchema.parse({
      schemaVersion: 4,
      command: 'no-op',
      status: 'no-op',
      sha: targetSha,
      transport: request.mode,
      runId: null,
      invocationId,
      observation: resolveReleaseObservationIdentity(config.project),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      orchestration,
      unattributedOrchestration: unattributedOrchestrationIntervals({
        startedAt,
        finishedAt,
        orchestration,
      }),
      plannedStages: [],
      stages: [],
      /* A no-op ran no cleanup and no fresh verification; absent, not zeroed. */
      cleanup: null,
      freshVerification: null,
      verificationOperations: [],
      activationOperations: [],
      plan,
      candidate: null,
      processActions: {},
      processDecisions: {},
      processActivation: null,
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: config.project.processActivation.targetBindingStrategy,
        interruptionMs: null,
      },
      publication,
      probes: {},
      reportPaths: [],
      slo: null,
      buildCaches: [],
      snapshot,
      failure: null,
    });
  }
  /*
   * A project that is built where it is deployed gets its bytes here, from a clean checkout of
   * the commit, unless the caller brought them: the transport below then carries what was built
   * and the node builds nothing.
   */
  const producerBuilds = !artifact && config.project.buildSite === 'producer';
  if (producerBuilds && (request.dirty || !['direct', 'local'].includes(request.mode)))
    throw new Error(
      `producer-build-requires-committed-direct-or-local-deploy: this project is built on the machine that deploys it, and a ${request.dirty ? 'dirty' : request.mode} deploy builds on the node`,
    );
  if (request.mode !== 'actions')
    await assertTargetReady({
      config,
      mode: request.mode,
      sha: targetSha,
      restoresSources: !artifact && !producerBuilds,
      ...(executables?.ssh ? { ssh: executables.ssh } : {}),
    });
  const result = await dispatchDeployTransport({
    config: withOneShotRetiredAddresses(config, request.retiredAddresses),
    producerBuilds,
    artifact,
    invocationId,
    sha: targetSha,
    activeSha: lineageAnchorSha,
    lineageAnchorSha: lineageAnchorSha ?? undefined,
    plan,
    request,
    startedAt,
    orchestration,
    releaseIntent,
    predecessorReplacements,
    replacedPaths,
    snapshot,
    executables,
  });
  return ReleaseCommandResultSchema.parse(result);
}

function dispatchDeployTransport(input: {
  config: ReleaseDeployConfig;
  producerBuilds: boolean;
  artifact: ReleaseDeployArtifact | undefined;
  invocationId: string;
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
  const transport = (carried: ReleaseDeployArtifact | undefined) =>
    executeDeployTransport({
      config: input.config,
      invocationId: input.invocationId,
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
    });
  return input.producerBuilds
    ? withProducedArtifact(
        { config: input.config, sha: input.sha, plan: input.plan },
        transport,
      )
    : transport(input.artifact);
}

function withOneShotRetiredAddresses(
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

async function readReleaseIntent(filePath: string): Promise<ReleaseIntentDeclaration> {
  const raw = await Bun.file(filePath).json();
  const sealed = ReleaseIntentDeclarationSchema.safeParse(raw);
  if (sealed.success) return sealed.data;
  return sealReleaseIntentDeclaration(ReleaseIntentDeclarationBodySchema.parse(raw));
}

async function releaseSubject(config: ReleaseDeployConfig, sha: string): Promise<string> {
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
