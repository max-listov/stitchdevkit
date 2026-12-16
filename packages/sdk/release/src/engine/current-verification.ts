import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { sourceNotCaptured } from '../release/content-contract.ts';
import { readReleasePassportFacts } from '../release/passport-read.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { restoreRuntimeManifestRollbackIdentity } from '../runtime/manifest.ts';
import { publishActiveRuntimeManifest } from '../runtime/manifest-publication.ts';
import { readPublishedRuntimeManifestSha } from '../runtime/manifest-registry.ts';
import { describeAttemptFailure, failureKind, writeReleaseAttempt } from './attempt.ts';
import { runHostRequirements } from './candidate.ts';
import type { ReleaseLogWindow } from './evidence-schema.ts';
import { createReleaseLayout, getActiveReleaseSha } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import {
  readIssuedNodePorts,
  resolveExistingReleaseRuntimeProject,
} from './node-binding.ts';
import { withResolvedNodeDirectoryGrants } from './node-directories.ts';
import { withResolvedNodeRuntimeLauncher } from './node-runtime-launcher.ts';
import { withResolvedNodeSocketGrants } from './node-sockets.ts';
import { withResolvedNodeTrafficSwitchAddress } from './node-traffic-switch.ts';
import { type ReleaseOptions, ReleaseOptionsSchema } from './options-schema.ts';
import { resolveReleasePlannedStages } from './planned-stages.ts';
import { readReleasePrivateEnvironment } from './release-binding.ts';
import { ReleaseInvocationIdSchema } from './schema-core.ts';
import { verifyRelease } from './stages/verify.ts';

/**
 * Prove what is running, and record it.
 *
 * This runs as its own process, spawned so the verdict comes from freshly read
 * bytes — which means it starts from the consumer's declaration and whatever
 * the node answers, exactly like the release it is checking. It publishes the
 * manifest at the end, so it renders units, so it resolves the node's socket
 * grants itself; without them it refused every release of a socket-declaring
 * application with a message blaming the node. Resolution is idempotent when
 * the caller already did it.
 */
export async function resolveCurrentVerificationOptions(
  declaredProject: ReleaseOptions['project'],
  expectedSha: string,
  processMode: ReleaseOptions['processMode'] = 'supervisor',
  plan?: ReleaseOptions['plan'],
  nodeContext: ReleaseNodeContext = {},
): Promise<ReleaseOptions> {
  const project = await resolveExistingReleaseRuntimeProject(
    declaredProject,
    nodeContext.nodeStateRoot,
  );
  const options = ReleaseOptionsSchema.parse({
    ...nodeContext,
    command: 'verify',
    sha: expectedSha,
    project: await withResolvedNodeRuntimeLauncher({
      project: await withResolvedNodeTrafficSwitchAddress(
        await withResolvedNodeDirectoryGrants(
          await withResolvedNodeSocketGrants(project, nodeContext.nodeProfileFile),
          nodeContext.nodeProfileFile,
        ),
        nodeContext.nodeProfileFile,
      ),
      sha: expectedSha,
      command: 'verify',
      mode: 'retained-only',
      nodeStateRoot: nodeContext.nodeStateRoot,
    }),
    processMode,
    plan,
    nodeIssuedPorts: await readIssuedNodePorts(project, nodeContext.nodeStateRoot),
  });
  const layout = createReleaseLayout(options);
  const activeSha = await getActiveReleaseSha(layout);
  if (activeSha !== expectedSha) {
    throw new Error(`Fresh verification expected ${expectedSha}, active ${activeSha}`);
  }
  return options;
}

export async function publishVerifiedCurrentRelease(
  options: ReleaseOptions,
): Promise<void> {
  const layout = createReleaseLayout(options);
  /*
   * A proven revision is recorded as the one that is serving.
   *
   * This is the command whose whole job is to prove what is running, so it is
   * also the one that can end a disagreement between the process and the
   * registry. That disagreement used to be unreachable: a failed release moved
   * `current` without publishing, every later release refused on the mismatch,
   * and a re-run with no new commits planned a no-op — so the only revision
   * anybody could get a receipt for was one that had stopped serving a day
   * earlier. Nothing here activates or changes a byte; the verdict was reached
   * above, and this writes it down.
   */
  const subject = {
    ...readReleasePassportFacts(layout.releaseRoot),
    issuedPorts: options.nodeIssuedPorts,
    layout,
    project: options.project,
    nodeStateRoot: options.nodeStateRoot,
  };
  if ((await restoreRuntimeManifestRollbackIdentity(subject)) === 'restored') {
    console.log(
      `✓ restored the rollback identity of ${options.sha} from its release metadata`,
    );
  }
  await publishActiveRuntimeManifest({
    ...subject,
    expectedActiveReleaseSha: await readPublishedRuntimeManifestSha({
      layout,
      project: options.project,
    }),
  });
}

export async function verifyCurrentReleaseEvidence(
  declaredProject: ReleaseOptions['project'],
  expectedSha: string,
  processMode: ReleaseOptions['processMode'] = 'supervisor',
  plan?: ReleaseOptions['plan'],
  logWindow: ReleaseLogWindow = 'activation',
  nodeContext: ReleaseNodeContext = {},
): Promise<void> {
  const options = await resolveCurrentVerificationOptions(
    declaredProject,
    expectedSha,
    processMode,
    plan,
    nodeContext,
  );
  await inspectCurrentRelease(options, logWindow, true);
  await publishVerifiedCurrentRelease(options);
}

/** Current verification without asserting a new runtime publication. */
export async function inspectCurrentRelease(
  options: ReleaseOptions,
  logWindow: ReleaseLogWindow,
  persistVerification: boolean,
) {
  const privateEnvironment = await readReleasePrivateEnvironment(options);
  await runHostRequirements(options, privateEnvironment);
  return verifyRelease(options, privateEnvironment, { logWindow, persistVerification });
}

export async function verifyCurrentRelease(
  declaredProject: ReleaseOptions['project'],
  processMode: ReleaseOptions['processMode'] = 'supervisor',
  plan?: ReleaseOptions['plan'],
  nodeContext: ReleaseNodeContext = {},
  expectedSha?: string,
  invocationId?: string,
): Promise<void> {
  const correlatedInvocationId =
    invocationId === undefined ? null : ReleaseInvocationIdSchema.parse(invocationId);
  const project = await resolveExistingReleaseRuntimeProject(
    declaredProject,
    nodeContext.nodeStateRoot,
  );
  const identityOptions = ReleaseOptionsSchema.parse({
    ...nodeContext,
    command: 'verify',
    sha: '0'.repeat(40),
    project,
    processMode,
    plan,
  });
  const identityLayout = createReleaseLayout(identityOptions);
  const sha = await getActiveReleaseSha(identityLayout);
  if (!sha) throw new Error('Cannot verify current: no active release');
  if (expectedSha !== undefined && sha !== expectedSha) {
    throw new Error(`Fresh verification expected ${expectedSha}, active ${sha}`);
  }
  const options = ReleaseOptionsSchema.parse({
    ...nodeContext,
    command: 'verify',
    sha,
    project,
    processMode,
    plan,
    nodeIssuedPorts: await readIssuedNodePorts(project, nodeContext.nodeStateRoot),
  });
  const layout = createReleaseLayout(options);
  const startedAt = new Date().toISOString();
  const attemptId = randomUUID();
  const writeOutcome = async (failure: unknown | null): Promise<void> => {
    await writeReleaseAttempt(
      {
        latest: layout.attemptReportPath,
        archive: path.join(layout.attemptsRoot, `${sha}-${attemptId}.json`),
      },
      {
        schemaVersion: 2,
        attemptId,
        invocationId: correlatedInvocationId,
        releaseContent:
          (await readReleaseMetadata(layout)).releaseContent ?? sourceNotCaptured(),
        prepareOperations: [],
        prepareCommands: { count: 0, totalDurationMs: 0, totalWaitMs: 0 },
        observation: resolveReleaseObservationIdentity(project),
        availability: {
          status: 'not-measured',
          targetBindingStrategy: project.processActivation.targetBindingStrategy,
          interruptionMs: null,
        },
        command: 'verify',
        sha,
        previousSha: sha,
        currentSha: await getActiveReleaseSha(layout),
        status: failure === null ? 'verified' : 'failed',
        stage: 'verify',
        startedAt,
        finishedAt: new Date().toISOString(),
        failureCount: failure === null ? 0 : 1,
        failureKind: failure === null ? null : failureKind(failure),
        failureDetail: failure === null ? null : describeAttemptFailure(failure),
        transitionAt: new Date().toISOString(),
        transitionOrdinal: 0,
        recovery: 'not-needed',
        recoverySteps: [],
        recoveryReasons: [],
        releaseIntent: { status: 'not-provided' },
        candidateDigest: null,
        servingDigest: null,
        publication: null,
        candidateReused: false,
        candidateSealReused: null,
        database: {
          mode: 'executed',
          strategy: 'legacy',
          ordering: project.database?.ordering ?? 'build-before-migrate',
          stageEntered: false,
          pendingDetected: false,
          pendingFingerprint: null,
          migrationsApplied: false,
          restorePoint: null,
          safety: null,
          maintenance: null,
          transition: null,
          seedExecuted: false,
          mutationPossible: false,
        },
        contentProgress: null,
        content: null,
        plan: plan ?? null,
        gateEvidence: null,
        processActivation: null,
        plannedStages: resolveReleasePlannedStages({
          command: 'verify',
          hasActiveRelease: true,
          mutationBeforeBuild: false,
          contentSelected: false,
        }),
        stages: [],
        cleanup: null,
        freshVerification: null,
        snapshotBase: null,
        snapshotParent: null,
        workspace: null,
        coldPrepare: null,
        prepareCache: null,
        slowestCommands: [],
        gateCaches: [],
        buildCaches: [],
        buildInputFingerprints: {},
        /* Standalone verification carries no operator invocation to index. */
        abandonment: null,
        lifecycleNotification: { delivery: 'not-configured', detail: null },
        invocationIndexFailure: null,
        observationFailure: null,
        logArtifacts: [],
        probeAttempts: {},
        probeAttemptEvidence: {},
      },
    );
  };
  try {
    await verifyCurrentReleaseEvidence(
      project,
      sha,
      processMode,
      plan,
      'verification',
      nodeContext,
    );
    await writeOutcome(null);
  } catch (error) {
    await writeOutcome(error);
    throw error;
  }
}
