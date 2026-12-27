import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  ReleaseInvocationIdSchema,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import { nodeObservationStateRootForContext } from '../host-apps/paths.ts';
import { registerNodeReleaseObservationSource } from '../node/observation/register-source.ts';
import { sourceNotCaptured } from '../release/content-contract.ts';
import { appendLifecycleEventFromAttempt } from '../release/lifecycle-events.ts';
import { readReleasePassportFacts } from '../release/passport-read.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { restoreRuntimeManifestRollbackIdentity } from '../runtime/manifest.ts';
import { publishActiveRuntimeManifest } from '../runtime/manifest-publication.ts';
import { readPublishedRuntimeManifestSha } from '../runtime/manifest-registry.ts';
import {
  describeAttemptFailure,
  failureKind,
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from './attempt.ts';
import { runHostRequirements } from './candidate.ts';
import { operatorLine } from './command-output.ts';
import { errorRecordText } from './error-record.ts';
import type { ReleaseLogWindow, ReleaseMetadata } from './evidence-schema.ts';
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
import { type ReleaseAttempt, ReleaseAttemptSchema } from './outcome-schema.ts';
import { resolveReleasePlannedStages } from './planned-stages.ts';
import { readReleasePrivateEnvironment } from './release-binding.ts';
import { withReleaseRoleAddresses } from './role-addresses.ts';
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
  return {
    ...options,
    project: withReleaseRoleAddresses(options.project, {
      ...readReleasePassportFacts(layout.releaseRoot),
      issuedPorts: options.nodeIssuedPorts,
    }),
  };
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
    operatorLine(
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
    let metadata: ReleaseMetadata | null = null;
    try {
      metadata = await readReleaseMetadata(layout);
    } catch {
      // tolerates: missing or unreadable metadata must not mask the verification outcome itself.
    }
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
    const observation = resolveReleaseObservationIdentity(project);
    const attemptPath = path.join(layout.attemptsRoot, `${sha}-${attemptId}.json`);
    const attempt = ReleaseAttemptSchema.parse({
      ...(project.productRelease && metadata?.productRelease
        ? { productRelease: metadata.productRelease }
        : {}),
      schemaVersion: 2,
      attemptId,
      invocationId: correlatedInvocationId,
      releaseContent:
        metadata?.releaseContent ??
        (project.productRelease
          ? sourceNotCaptured()
          : { status: 'unavailable', reason: 'release-unit-not-declared' }),
      prepareOperations: [],
      prepareCommands: { count: 0, totalDurationMs: 0, totalWaitMs: 0 },
      observation,
      availability: {
        status: 'not-measured',
        targetBindingStrategy: project.processActivation.targetBindingStrategy,
        interruptionMs: null,
      },
      command: 'verify',
      sha,
      previousSha: metadata ? metadata.previousSha : sha,
      currentSha: await getActiveReleaseSha(layout),
      status: failure === null ? 'verified' : 'failed',
      stage: 'verify',
      startedAt,
      finishedAt,
      failureCount: failure === null ? 0 : 1,
      failureKind: failure === null ? null : failureKind(failure),
      failureDetail: failure === null ? null : describeAttemptFailure(failure),
      transitionAt: finishedAt,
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
      processActivation: metadata?.processActivation ?? null,
      plannedStages: resolveReleasePlannedStages({
        command: 'verify',
        hasActiveRelease: true,
        mutationBeforeBuild: false,
        contentSelected: false,
      }),
      stages: [{ id: 'verify', startedAt, finishedAt, durationMs }],
      cleanup: null,
      freshVerification:
        failure === null ? { sha, startedAt, finishedAt, durationMs } : null,
      snapshotBase: null,
      snapshotParent: null,
      workspace: null,
      coldPrepare: null,
      prepareCache: null,
      slowestCommands: [],
      gateCaches: [],
      buildCaches: [],
      buildInputFingerprints: {},
      abandonment: null,
      lifecycleNotification: { delivery: 'not-configured', detail: null },
      invocationIndexFailure: null,
      observationFailure: null,
      logArtifacts: [],
      probeAttempts: {},
      probeAttemptEvidence: {},
    });
    await writeReleaseAttempt(
      { latest: layout.attemptReportPath, archive: attemptPath },
      attempt,
    );
    if (correlatedInvocationId === null) return;
    let invocationIndexFailure: ReleaseAttempt['invocationIndexFailure'] = null;
    try {
      await writeReleaseInvocationPointer(
        path.join(layout.invocationsRoot, `${correlatedInvocationId}.json`),
        attempt,
      );
    } catch (error) {
      const detail = errorRecordText(error);
      invocationIndexFailure = { detail, observedAt: new Date().toISOString() };
      console.error(`Invocation index update failed: ${detail}`);
    }
    let observationFailure: ReleaseAttempt['observationFailure'] = null;
    try {
      if (observation && nodeContext.nodeStateRoot && nodeContext.nodeProfileFile) {
        const registration = await registerNodeReleaseObservationSource({
          identity: observation,
          runtimeRoot: layout.runtimeRoot,
          stateRoot: nodeObservationStateRootForContext({
            stateRoot: nodeContext.nodeStateRoot,
            profileFile: nodeContext.nodeProfileFile,
          }),
        });
        if (registration === 'conflict') {
          observationFailure = {
            detail: 'node-release-observation-source-conflict',
            observedAt: new Date().toISOString(),
          };
        }
      }
    } catch (error) {
      observationFailure = {
        detail: errorRecordText(error),
        observedAt: new Date().toISOString(),
      };
    }
    try {
      await appendLifecycleEventFromAttempt({
        runtimeRoot: layout.runtimeRoot,
        attempt,
        attemptPath,
      });
    } catch (error) {
      observationFailure ??= {
        detail: errorRecordText(error),
        observedAt: new Date().toISOString(),
      };
    }
    if (invocationIndexFailure !== null || observationFailure !== null) {
      await writeReleaseAttempt(
        { latest: layout.attemptReportPath, archive: attemptPath },
        { ...attempt, invocationIndexFailure, observationFailure },
      );
    }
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
