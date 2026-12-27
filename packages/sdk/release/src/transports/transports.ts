import { randomUUID } from 'node:crypto';
import type { Actor } from '../../../src/actor.ts';
import type { ReleaseOperatorTiming } from '../../../src/release-observability.ts';
import type { ArtifactIdentity } from '../artifact/artifact-identity-contract.ts';
import { partitionReleaseGatesByExecution } from '../contract/commands.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { RetiredDeploymentHandoff } from '../deployment/retired-handoff.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type { ExecutedGateEvidence } from '../plan/gate-execution.ts';
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import { wrapReleaseCanonicalJsonError } from '../release/canonical-json-refusal.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
  type ReleaseOrchestrationTiming,
} from '../release/result-schema.ts';
import {
  attemptMaintenanceDataMs,
  releaseSloVerdict,
  unattributedOrchestrationIntervals,
} from '../release/slo.ts';
import { buildDeployTimingBreakdown } from '../release/verified-release-event-contract.ts';
import { assertPlanExecutedAsRequested, dispatchActions } from './actions.ts';
import {
  type DirectSourceGateRun,
  executeDirectSourceGateRun,
  operatorStateRoot,
  type ReusedSourceGateRun,
} from './direct-gate-evidence.ts';
import { defaultTransportExecutables, type TransportExecutables } from './executables.ts';
import { type FailedReleaseOutcome, readFailedReleaseOutcome } from './failed-outcome.ts';
import { gatesBesidePrewarm } from './gates-beside-prewarm.ts';
import { ReleaseInvocationFailure } from './invocation-failure.ts';
import { LauncherObservationError } from './launcher-observation.ts';
import { prewarmDeployTransport, runLocal } from './local-transport.ts';
import { readOutcome } from './outcome-read.ts';
import { preparePortableArtifact, runDirect } from './portable-transport.ts';
import { dispatchedWorkflowRunId, publishDeploySource } from './publication.ts';
import {
  dispatcherKnowsProductionIdentity,
  shouldShipFullSourceBundle,
} from './repository.ts';
import type { DeployMode } from './schemas.ts';
import { countedSourceGateRun } from './source-gate-count.ts';

/**
 * Producer bytes and sealed gate evidence carried by the canonical transport. Which bytes — the
 * tree, the plan's outputs and their digest — is said once, by the evidence.
 */
export interface ReleaseDeployArtifact {
  identity: ArtifactIdentity;
  buildInputFingerprints?: Readonly<Record<string, string>>;
  gates: ExecutedGateEvidence;
  /** Measured producer-side build and gate durations when built by `withProducedArtifact`. */
  timing?: { buildMs: number; gateMs: number };
}

function buildOperatorTiming(input: {
  startedAt: Date;
  orchestration: readonly ReleaseOrchestrationTiming[];
  artifact?: ReleaseDeployArtifact;
  gateEvidencePath?: string;
}): ReleaseOperatorTiming {
  const sourceGateEntries = input.orchestration.filter(
    (entry) => entry.id === 'source-gates',
  );
  const artifactGateMs = input.artifact?.timing?.gateMs ?? null;
  const gateMs =
    sourceGateEntries.length > 0 || artifactGateMs !== null
      ? sourceGateEntries.reduce((sum, entry) => sum + entry.durationMs, 0) +
        (artifactGateMs ?? 0)
      : null;
  const publishEntries = input.orchestration.filter((entry) => entry.id === 'publish');
  const publishMs =
    publishEntries.length > 0
      ? publishEntries.reduce((sum, entry) => sum + entry.durationMs, 0)
      : null;
  return {
    preLaunchMs: Math.max(0, Date.now() - input.startedAt.getTime()),
    includesSourceGates:
      sourceGateEntries.length > 0 ||
      artifactGateMs !== null ||
      input.gateEvidencePath !== undefined,
    gateMs,
    buildMs: input.artifact?.timing?.buildMs ?? null,
    publishMs,
  };
}

export async function executeDeployTransport(input: {
  config: ReleaseDeployConfig;
  sha: string;
  invocationId?: string;
  actor?: Actor;
  activeSha: string | null;
  lineageAnchorSha?: string;
  plan: ComponentReleasePlan;
  mode: DeployMode;
  startedAt: Date;
  orchestration: ReleaseOrchestrationTiming[];
  gateEvidencePath?: string;
  planIntent?: string;
  releaseIntent?: ReleaseIntentDeclaration;
  snapshot?: { baseSha: string; parentSha: string; branch: string };
  replacedPaths?: string[];
  executables?: Partial<TransportExecutables>;
  /**
   * Built bytes to carry, so the receiving node adopts instead of building.
   * Absent, the source bundle remains the whole story: nothing about the
   * existing path changes for a project that did not declare transferability.
   */
  artifact?: ReleaseDeployArtifact;
  /** Verified retired-deployment handoff for relocated pre-activation source gates. */
  retiredHandoff?: RetiredDeploymentHandoff | null;
}): Promise<ReleaseCommandResult> {
  const invocationId = input.invocationId ?? randomUUID();
  let launcherInvoked = input.mode === 'actions' || input.mode === 'local';
  /* The release reaches the node exactly when its launcher is invoked; the stream's phase says so. */
  if (launcherInvoked) activeReleaseProgress()?.enter('node');
  try {
    return await executeDeployTransportInner({ ...input, invocationId }, () => {
      launcherInvoked = true;
      activeReleaseProgress()?.enter('node');
    });
  } catch (error) {
    if (error instanceof ReleaseInvocationFailure) throw error;
    /* A local release is told by the exit of its launcher; the attempt it left says why. */
    const local = input.mode === 'local';
    if (
      local ||
      (error instanceof LauncherObservationError && error.reason === 'engine-failed')
    ) {
      let outcome: FailedReleaseOutcome | undefined;
      try {
        outcome = await readFailedReleaseOutcome({
          config: input.config,
          sha: input.sha,
          invocationId,
          mode: local ? 'local' : 'direct',
          ssh: input.executables?.ssh ?? defaultTransportExecutables.ssh,
        });
      } catch (readError) {
        console.error(
          `Failed engine outcome unavailable: ${readError instanceof Error ? readError.message : String(readError)}`,
        );
      }
      const cause =
        local && outcome?.attempt.failureDetail
          ? new Error(
              `the release failed at ${outcome.attempt.stage}: ${outcome.attempt.failureDetail}`,
              { cause: error },
            )
          : error;
      throw new ReleaseInvocationFailure('ambiguous', cause, outcome, {
        invocationId,
        sha: input.sha,
      });
    }
    throw new ReleaseInvocationFailure(
      launcherInvoked ? 'ambiguous' : 'launcher-not-invoked',
      error,
      undefined,
      { invocationId, sha: input.sha },
    );
  }
}

/**
 * The source gates of a direct release: counted from a green run of the same tree, run beside the
 * node prewarm, or none when the plan has no source gate or the release carries its own proof.
 */
async function directReleaseSourceGates(
  input: Parameters<typeof executeDeployTransport>[0] & { invocationId: string },
  measure: <T>(
    id: ReleaseOrchestrationTiming['id'],
    action: () => Promise<T>,
  ) => Promise<T>,
  executables: TransportExecutables,
): Promise<DirectSourceGateRun | ReusedSourceGateRun | null> {
  const sourceGates = partitionReleaseGatesByExecution(
    input.config.project,
    input.plan,
  ).source;
  const stateRoot = operatorStateRoot({
    project: input.config.project,
    operatorStateRoot: input.config.operatorStateRoot,
  });
  const prewarm = (signal?: AbortSignal) =>
    measure('prewarm', () =>
      prewarmDeployTransport({
        config: input.config,
        sha: input.sha,
        activeSha: input.activeSha,
        plan: input.plan,
        executables,
        ...(signal ? { signal } : {}),
        ...(input.lineageAnchorSha ? { lineageAnchorSha: input.lineageAnchorSha } : {}),
      }),
    );
  if (sourceGates.length === 0 || input.snapshot || input.artifact) return null;
  const counted = await countedSourceGateRun({
    project: input.config.project,
    projectRoot: input.config.projectRoot,
    sha: input.sha,
    plan: input.plan,
    stateRoot,
    retiredHandoff: input.retiredHandoff,
    onTiming: (timing) => input.orchestration.push(timing),
  });
  if (counted) {
    await prewarm();
    return counted;
  }
  return gatesBesidePrewarm(
    (signal) =>
      executeDirectSourceGateRun({
        project: input.config.project,
        projectRoot: input.config.projectRoot,
        sha: input.sha,
        plan: input.plan,
        stateRoot,
        runId: `direct-${input.invocationId}`,
        signal,
        retiredHandoff: input.retiredHandoff,
        onTiming: (timing) => input.orchestration.push(timing),
      }).catch((cause: unknown) => {
        if (signal.aborted && cause === signal.reason) throw cause;
        throw new ReleaseInvocationFailure('launcher-not-invoked', cause, undefined, {
          invocationId: input.invocationId,
          sha: input.sha,
          stage: 'candidate',
        });
      }),
    prewarm,
  );
}

async function executeDeployTransportInner(
  input: Parameters<typeof executeDeployTransport>[0] & { invocationId: string },
  onLauncherInvoked: () => void,
): Promise<ReleaseCommandResult> {
  const executables = { ...defaultTransportExecutables, ...input.executables };
  const measure = async <T>(
    id: ReleaseOrchestrationTiming['id'],
    action: () => Promise<T>,
  ): Promise<T> => {
    const stageStartedAt = new Date();
    try {
      return await action();
    } catch (error) {
      throw wrapReleaseCanonicalJsonError(error, { stage: id });
    } finally {
      const stageFinishedAt = new Date();
      input.orchestration.push({
        id,
        startedAt: stageStartedAt.toISOString(),
        finishedAt: stageFinishedAt.toISOString(),
        durationMs: stageFinishedAt.getTime() - stageStartedAt.getTime(),
      });
    }
  };
  const publication = await measure('publish', () =>
    publishDeploySource({
      config: input.config,
      sha: input.sha,
      mode: input.mode,
      snapshot: input.snapshot !== undefined,
    }),
  );
  let runId: string;
  if (input.mode === 'actions') {
    runId = String(
      await measure('transport', () =>
        dispatchActions({
          config: input.config,
          sha: input.sha,
          planIntent: input.planIntent ?? '',
          snapshot: input.snapshot,
          invocationId: input.invocationId,
          releaseIntent: input.releaseIntent,
          executables,
        }),
      ),
    );
  } else if (input.mode === 'dispatched') {
    const dispatchRunId = dispatchedWorkflowRunId();
    const operatorTiming = buildOperatorTiming(input);
    await measure('artifact', async () => {
      const fullBundle = await shouldShipFullSourceBundle({
        config: input.config,
        mode: 'dispatched',
        sha: input.sha,
        activeSha: input.activeSha,
        snapshot: input.snapshot ?? null,
        ssh: executables.ssh,
      });
      await preparePortableArtifact({
        ...input,
        operatorTiming,
        ...(fullBundle ? { fullBundle: true } : {}),
      });
    });
    await measure('transport', () =>
      runDirect({
        ...input,
        operatorTiming,
        executables,
        transportRunId: dispatchRunId,
        invocationId: input.invocationId,
        onLauncherInvoked,
        withGateEvidence: input.gateEvidencePath !== undefined,
        ...(input.lineageAnchorSha ? { lineageAnchorSha: input.lineageAnchorSha } : {}),
      }),
    );
    runId = dispatchRunId;
  } else if (input.mode === 'direct') {
    const directGateRun = await directReleaseSourceGates(input, measure, executables);
    const operatorTiming = buildOperatorTiming(input);
    await measure('artifact', async () => {
      const fullBundle = await shouldShipFullSourceBundle({
        config: input.config,
        mode: 'direct',
        sha: input.sha,
        activeSha: input.activeSha,
        snapshot: input.snapshot ?? null,
        ssh: executables.ssh,
      });
      await preparePortableArtifact({
        config: input.config,
        sha: input.sha,
        activeSha: input.activeSha,
        plan: input.plan,
        operatorTiming,
        ...(fullBundle ? { fullBundle: true } : {}),
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.snapshot ? { snapshot: input.snapshot } : {}),
        ...(input.artifact ? { artifact: input.artifact } : {}),
        ...(input.releaseIntent ? { releaseIntent: input.releaseIntent } : {}),
        ...(directGateRun
          ? { directGateRun: { run: directGateRun, invocationId: input.invocationId } }
          : {}),
      });
    });
    await measure('transport', () =>
      runDirect({
        ...input,
        operatorTiming,
        executables,
        transportRunId: `direct-${input.invocationId}`,
        invocationId: input.invocationId,
        onLauncherInvoked,
        withGateEvidence: directGateRun !== null,
        ...(input.lineageAnchorSha ? { lineageAnchorSha: input.lineageAnchorSha } : {}),
      }),
    );
    runId = `direct-${input.sha}`;
  } else {
    const operatorTiming = buildOperatorTiming(input);
    await measure('artifact', async () => {
      const fullBundle = await shouldShipFullSourceBundle({
        config: input.config,
        mode: 'local',
        sha: input.sha,
        activeSha: input.activeSha,
        snapshot: input.snapshot ?? null,
      });
      await preparePortableArtifact({
        config: input.config,
        sha: input.sha,
        activeSha: input.activeSha,
        plan: input.plan,
        operatorTiming,
        ...(fullBundle ? { fullBundle: true } : {}),
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.snapshot ? { snapshot: input.snapshot } : {}),
        ...(input.artifact ? { artifact: input.artifact } : {}),
        ...(input.releaseIntent ? { releaseIntent: input.releaseIntent } : {}),
      });
    });
    await measure('transport', () => runLocal({ ...input, operatorTiming, executables }));
    runId = `local-${input.sha}`;
  }
  const outcome = await measure('evidence-read', () =>
    readOutcome({
      config: input.config,
      sha: input.sha,
      mode: input.mode,
      ssh: executables.ssh,
    }),
  );
  /*
   * Correlation is unconditional now. It used to be skipped whenever a project
   * had not opted into the second protocol, which meant the check that proves a
   * receipt belongs to this invocation was off by default for anyone who had
   * not moved — a guarantee that existed only for those who asked for it.
   */
  if (outcome.receipt.invocationId !== input.invocationId) {
    throw new Error(
      `Production receipt invocation mismatch: expected ${input.invocationId}, got ${outcome.receipt.invocationId ?? 'none'}`,
    );
  }
  /*
   * The comparison holds production to a plan this machine derived, so it is
   * worth exactly as much as that derivation. A dispatcher that never read
   * production's identity — the hosted transport, where reading it is the
   * access the mode exists to avoid — derives from an unknown active SHA and
   * gets a full release every time, while the run reads the real identity and
   * may legitimately derive a selective one. Asserting one against the other
   * would fail after production had already activated and verified, which is
   * the failure `assertPlanExecutedAsRequested` was itself narrowed to stop
   * causing.
   *
   * What that dispatch is held to instead is what it actually sent: the
   * operator's plan intent, substituted into the run's own plan and deploy
   * commands after the workflow's allowlist check. The run derives once and
   * executes what it derived.
   */
  if (dispatcherKnowsProductionIdentity(input.mode)) {
    assertPlanExecutedAsRequested(input.plan, outcome.receipt.plan);
  }
  const finishedAt = new Date();
  return ReleaseCommandResultSchema.parse({
    schemaVersion: 4,
    command: 'deploy',
    status: 'succeeded',
    sha: input.sha,
    transport: input.mode,
    runId,
    attemptId: outcome.receipt.attemptId,
    invocationId: outcome.receipt.invocationId ?? input.invocationId,
    ...((outcome.receipt.actor ?? input.actor)
      ? { actor: outcome.receipt.actor ?? input.actor }
      : {}),
    ...(outcome.receipt.attemptNumber !== undefined
      ? { attemptNumber: outcome.receipt.attemptNumber }
      : {}),
    timing: buildDeployTimingBreakdown({
      stages: outcome.receipt.stages,
      freshVerificationDurationMs: outcome.receipt.freshVerification.durationMs,
      prepareOperations: outcome.receipt.prepareOperations,
      gateEvidence: outcome.receipt.gateEvidence,
      ...(outcome.receipt.operatorTiming
        ? { operatorTiming: outcome.receipt.operatorTiming }
        : {}),
    }),
    observation: outcome.receipt.observation,
    invocationIndexFailure: outcome.receipt.invocationIndexFailure ?? null,
    observationFailure: outcome.receipt.observationFailure ?? null,
    startedAt: input.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - input.startedAt.getTime(),
    orchestration: input.orchestration,
    unattributedOrchestration: unattributedOrchestrationIntervals({
      startedAt: input.startedAt,
      finishedAt,
      orchestration: input.orchestration,
    }),
    plannedStages: outcome.receipt.plannedStages,
    stages: outcome.receipt.stages,
    cleanup: outcome.receipt.cleanup,
    freshVerification: outcome.receipt.freshVerification,
    verificationOperations: outcome.verification.operations,
    activationOperations: outcome.verification.processActivation?.operations ?? [],
    plan: outcome.verification.plan ?? input.plan,
    database: outcome.receipt.database,
    candidate: {
      digest: outcome.receipt.candidateDigest,
      reused: outcome.receipt.candidateReused,
      sealReused: outcome.receipt.candidateSealReused,
    },
    processActions: outcome.verification.processActions,
    processDecisions: outcome.verification.processDecisions,
    processActivation: outcome.verification.processActivation,
    runtimePublication: outcome.receipt.runtimePublication,
    releaseIntent: outcome.receipt.releaseIntent,
    serviceAvailability: outcome.receipt.availability,
    publication,
    probes: outcome.verification.probes,
    reportPaths: [outcome.paths.verification, outcome.paths.receipt],
    slo: releaseSloVerdict({
      kind: input.plan.kind,
      durationMs: finishedAt.getTime() - input.startedAt.getTime(),
      coldPrepare: outcome.receipt.coldPrepare,
      prepareDecision: outcome.receipt.prepareCache?.decision ?? null,
      coldPreparationDurationMs: outcome.receipt.prepareOperations
        .filter((operation) => operation.id === 'install' || operation.id === 'generate')
        .reduce((duration, operation) => duration + operation.durationMs, 0),
      buildCaches: outcome.receipt.buildCaches,
      preparedCandidate: outcome.receipt.candidateSealReused === true,
      preparedBuild: outcome.receipt.candidateReused,
      transport: input.mode,
      maintenanceDataMs: attemptMaintenanceDataMs(outcome.receipt),
    }),
    snapshot: input.snapshot ?? null,
    replacedPaths: input.replacedPaths ?? [],
    workspace: outcome.receipt.workspace ?? null,
    slowestCommands: outcome.receipt.slowestCommands ?? [],
    prepareCache: outcome.receipt.prepareCache,
    buildCaches: outcome.receipt.buildCaches,
    failure: null,
  });
}
