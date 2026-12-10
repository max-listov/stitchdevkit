import path from 'node:path';
import { readAttachedFailedRoleLogs } from '../../cli/failed-role-logs.ts';
import { registerNodeReleaseObservationSource } from '../../node/observation/release-exporter.ts';
import { sourceNotCaptured } from '../../release/content-contract.ts';
import { bindReleaseIntentEvidence } from '../../release/intent-evidence.ts';
import { appendLifecycleEventFromAttempt } from '../../release/lifecycle-events.ts';
import { deliverReleaseLifecycleNotification } from '../../release/lifecycle-notification.ts';
import {
  describeAttemptFailure,
  failureKind,
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from '../attempt.ts';
import { errorRecordText } from '../error-record.ts';
import { getActiveReleaseSha, pathExists } from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../outcome-schema.ts';
import { ReleaseProbePhaseFailure } from '../stages/preflight.ts';
import type { ReleaseRunContext } from './context.ts';
import { accountedPrepareOperations } from './prepare-operations.ts';

type AttemptStatus = 'running' | 'rehearsed' | 'verified' | 'failed';

/**
 * The attempt document of the run as it stands: the one place `ReleaseAttemptSchema` is
 * assembled. Every state transition writes it again, so it must say everything the run knows.
 */
async function buildAttempt(
  context: ReleaseRunContext,
  status: AttemptStatus,
  failure: unknown,
): Promise<ReleaseAttempt> {
  const { options, layout, attemptId, stageLog } = context;
  const metadata =
    options.project.productRelease && (await pathExists(layout.metadataPath))
      ? await readReleaseMetadata(layout)
      : null;
  return ReleaseAttemptSchema.parse({
    ...(options.project.productRelease && metadata
      ? { productRelease: metadata.productRelease }
      : {}),
    releaseContent:
      metadata?.releaseContent ??
      (options.project.productRelease
        ? sourceNotCaptured()
        : { status: 'unavailable', reason: 'release-unit-not-declared' }),
    schemaVersion: 2,
    attemptId,
    invocationId: options.invocationId ?? null,
    ...(options.actor ? { actor: options.actor } : {}),
    ...(context.attemptNumber !== undefined
      ? { attemptNumber: context.attemptNumber }
      : {}),
    ...(options.operatorTiming ? { operatorTiming: options.operatorTiming } : {}),
    observation: context.observation,
    availability: context.availability,
    command: options.command,
    sha: options.sha,
    previousSha: context.previousSha,
    currentSha: await getActiveReleaseSha(layout),
    status,
    stage: context.failedStage ?? context.progress.activeStage,
    startedAt: context.startedAt,
    finishedAt: status === 'running' ? null : new Date().toISOString(),
    transitionAt: new Date().toISOString(),
    transitionOrdinal: context.stageNumber,
    failureCount: status === 'failed' ? context.failures.length : 0,
    failureKind: status === 'failed' ? failureKind(failure) : null,
    failureDetail: status === 'failed' ? describeAttemptFailure(failure) : null,
    ...(status === 'failed' && readAttachedFailedRoleLogs(failure).length > 0
      ? { failedRoleLogs: readAttachedFailedRoleLogs(failure) }
      : {}),
    recovery: context.recovery,
    recoverySteps: context.recoverySteps,
    recoveryReasons: context.recoveryReasons,
    candidateDigest: context.candidateDigest,
    servingDigest: context.servingDigest,
    publication: options.publication ?? null,
    candidateReused: context.candidateReused,
    candidateSealReused: context.candidateSealReused,
    database: context.databaseEvidence,
    content: context.contentEvidence,
    contentProgress: context.contentProgress,
    plan: options.plan ?? null,
    gateEvidence: context.gateEvidence,
    processActivation: context.processActivation ?? null,
    runtimePublication: context.runtimePublication,
    releaseIntent: bindReleaseIntentEvidence({
      declaration: options.releaseIntent,
      relation: status === 'verified' ? 'delivered' : 'intended',
      invocationId: options.invocationId,
      attemptId,
      sha: options.sha,
      changeSetDigest: context.candidateDigest,
    }),
    plannedStages: context.plannedStages,
    stages: context.stageTimings,
    cleanup: context.cleanupReport,
    freshVerification: context.freshVerification,
    snapshotBase: options.snapshotBase,
    snapshotParent: options.snapshotParent,
    workspace: context.workspaceOutcome,
    coldPrepare: context.coldPrepare,
    prepareCache: context.prepareCacheEvidence,
    prepareOperations: accountedPrepareOperations(context),
    prepareCommands: stageLog?.stageCommandWork('prepare') ?? {
      count: 0,
      totalDurationMs: 0,
      totalWaitMs: 0,
    },
    slowestCommands: stageLog?.slowestCommands() ?? [],
    gateCaches: context.gateCacheHits,
    buildCaches: context.buildCacheHits,
    buildInputFingerprints: context.buildInputFingerprints,
    abandonment: null,
    lifecycleNotification: context.lifecycleNotification,
    invocationIndexFailure: context.invocationIndexFailure,
    observationFailure: context.observationFailure,
    logArtifacts: context.logArtifacts,
    probeAttempts: failure instanceof ReleaseProbePhaseFailure ? failure.attempts : {},
    probeAttemptEvidence:
      failure instanceof ReleaseProbePhaseFailure ? failure.attemptEvidence : {},
  });
}

/**
 * Tells the journals beside the attempt that it moved.
 *
 * Discovery precedes the first append, so a writer crash cannot orphan its journal. The
 * lifecycle event is durable before whoever subscribed is notified, so the notification says
 * that the journal moved and is never the record of the move: bounded, fail-open, and unable
 * to change what the release did. A failure in either step is carried on the attempt.
 */
async function publishTransition(
  context: ReleaseRunContext,
  attempt: ReleaseAttempt,
): Promise<void> {
  const { options, layout, observation } = context;
  try {
    if (
      observation &&
      options.nodeObservationStateRoot &&
      !context.observationSourceRegistered
    ) {
      const registration = await registerNodeReleaseObservationSource({
        identity: observation,
        runtimeRoot: layout.runtimeRoot,
        stateRoot: options.nodeObservationStateRoot,
      });
      if (registration === 'conflict') {
        context.observationFailure = {
          detail: 'node-release-observation-source-conflict',
          observedAt: new Date().toISOString(),
        };
      } else {
        // Reconciliation can transfer discovery to the catalog or explicitly retire it.
        // Neither change is a reason for this same invocation to claim membership again.
        // Failures remain retryable; only success is remembered, without a global cache.
        context.observationSourceRegistered = true;
      }
    }
  } catch (error) {
    context.observationFailure = {
      detail: errorRecordText(error),
      observedAt: new Date().toISOString(),
    };
  }
  try {
    const record = await appendLifecycleEventFromAttempt({
      runtimeRoot: layout.runtimeRoot,
      attempt,
      attemptPath: path.join(
        layout.attemptsRoot,
        `${options.sha}-${context.attemptId}.json`,
      ),
    });
    context.lifecycleNotification = await deliverReleaseLifecycleNotification({
      notify: options.lifecycleNotifier,
      topic: options.lifecycleTopic,
      record,
    });
    if (context.lifecycleNotification.delivery === 'failed') {
      console.error(
        `Release lifecycle notification failed: ${context.lifecycleNotification.detail}`,
      );
    }
  } catch (error) {
    context.observationFailure = {
      detail: errorRecordText(error),
      observedAt: new Date().toISOString(),
    };
  }
}

/** Writes the attempt for `status`, its invocation pointer and the lifecycle journals. */
export async function writeAttempt(
  context: ReleaseRunContext,
  status: AttemptStatus,
  failure: unknown = null,
): Promise<void> {
  const { options, layout, attemptId } = context;
  const attempt = await buildAttempt(context, status, failure);
  await writeReleaseAttempt(
    {
      latest: layout.attemptReportPath,
      archive: path.join(layout.attemptsRoot, `${options.sha}-${attemptId}.json`),
    },
    attempt,
  );
  if (options.invocationId) {
    try {
      await writeReleaseInvocationPointer(
        path.join(layout.invocationsRoot, `${options.invocationId}.json`),
        attempt,
      );
    } catch (error) {
      const detail = errorRecordText(error);
      // Preserve the first observed failure across the attempt and its receipt.
      // Retrying this projection must not replace their shared evidence with a
      // later temporary-file name from the same failed write.
      context.invocationIndexFailure ??= {
        detail,
        observedAt: new Date().toISOString(),
      };
      console.error(`Invocation index update failed: ${detail}`);
    }
  }
  await publishTransition(context, attempt);
  // Delivery follows the durable journal append. Persist its verdict on this same
  // transition: rebuilding would change the event identity and append it twice.
  // Receipts and invocation pointers bind the attempt ID, not these delivery fields.
  await writeReleaseAttempt(
    {
      latest: layout.attemptReportPath,
      archive: path.join(layout.attemptsRoot, `${options.sha}-${attemptId}.json`),
    },
    {
      ...attempt,
      lifecycleNotification: context.lifecycleNotification,
      invocationIndexFailure: context.invocationIndexFailure,
      observationFailure: context.observationFailure,
    },
  );
}
