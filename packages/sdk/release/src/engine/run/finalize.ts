import { operatorLine } from '../command-output.ts';
import { verifyCurrentReleaseEvidence } from '../current-verification.ts';
import { readDatabaseMaintenanceEvidence } from '../database-maintenance-state.ts';
import { scheduleReleaseGc } from '../gc.ts';
import type { ReleaseLayout } from '../layout.ts';
import { getActiveReleaseSha } from '../layout.ts';
import { readReleaseRetentionMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { ReleaseFinalization } from '../release.ts';
import {
  describeCandidateGateState,
  removeCandidateGateHandoff,
  removeCandidateGateState,
} from '../release-binding.ts';
import { cleanupReleases } from '../stages/cleanup.ts';
import { syncDeclaredWorkspace } from '../stages/workspace.ts';
import { publishRuntimeManifest } from './activation-stages.ts';
import type { ReleaseRunContext } from './context.ts';
import { recordMaintenanceFailure } from './database-stages.ts';
import { classifyFailure, recordPublicationFailure } from './failure-classification.ts';
import { runStage } from './stage-runner.ts';

/**
 * The release this invocation activated and was rolled away from, if there is one.
 *
 * A release root is a checkout plus its build outputs — measured at 2.9 GB on
 * one production host — and a run that fails leaves it there. Retention would
 * collect it, except that the invocation's own attempt is written as `running`
 * while its stages execute, so the failing run's cleanup read its own record
 * and pinned the root it had just abandoned. The run that could reclaim it was
 * therefore the next successful one, which on a host with no space left is the
 * run that never comes: the attempt failed *because* the disk was full, and
 * what it laid down made the next attempt likelier to fail the same way.
 *
 * Activation is the line, and it is not the line the incident report drew. That
 * release *did* activate — activation precedes verification — and was rolled
 * away from when verification failed, which is what makes it abandoned: the
 * previous release is serving again and nothing will ever roll forward into
 * these bytes. Retrying this sha would rebuild the same bytes and fail the same
 * way; the fix is a different commit, with a root of its own.
 *
 * A failure *before* activation is the opposite case and keeps its candidate.
 * There the bytes are a prepared candidate the next attempt at this sha reuses
 * — a gate that refused, an install that broke — and discarding it would throw
 * away the install and build a warm retry is for. Retention governs it from
 * then on, as it governs every other cache.
 *
 * Nor is anything named when the run did not fail: `rehearse` and `prewarm`
 * reach this cleanup having deliberately activated nothing. A release still
 * serving is never named either, which covers the `manual` recovery policy and
 * a rollback that did not complete, and a `rollback` command targets a release
 * that did serve and is excluded outright. Every other pin still applies — this
 * removes one pin that protects nothing, it does not remove a release.
 */
export async function abandonedReleaseSha(
  options: ReleaseOptions,
  layout: ReleaseLayout,
): Promise<string | undefined> {
  if (options.command === 'rollback') return undefined;
  if ((await getActiveReleaseSha(layout)) === options.sha) return undefined;
  // tolerates: metadata that cannot be read; it names no abandoned release, and its pin stays.
  const metadata = await readReleaseRetentionMetadata(layout).catch(() => null);
  if (!metadata) return undefined;
  const progress = metadata.processActivation?.progress;
  return metadata.activatedAt !== null ||
    (metadata.processActivation !== null &&
      (progress === undefined ||
        progress.candidateStart === 'attempted' ||
        progress.candidateStart === 'observed'))
    ? options.sha
    : undefined;
}

/**
 * Mirrors the activated release into the declared working clone.
 *
 * Strictly fail-open: production is already verified, and a workspace problem is data in the
 * attempt, never a failed release.
 */
async function syncWorkspace(context: ReleaseRunContext): Promise<void> {
  const { options, layout } = context;
  try {
    context.workspaceOutcome = await syncDeclaredWorkspace(options, layout);
  } catch (error) {
    context.workspaceOutcome = {
      schemaVersion: 2,
      status: 'failed',
      detail: {
        reason: 'unexpected-failure',
        observedAt: new Date().toISOString(),
        statusLines: [],
        statusLineCount: 0,
        exitCode: null,
        stderr: String(error).slice(0, 4_096),
        workspaceHead: null,
        requestedSha: options.sha,
        previousSuccessfulSync: null,
        previousOutcome: null,
      },
    };
  }
}

/** The verification of the serving release from scratch, unless the caller supplied its own. */
function freshVerifier(
  context: ReleaseRunContext,
  finalization: ReleaseFinalization | undefined,
): () => Promise<void> {
  const { options } = context;
  return (
    finalization?.verifyFresh ??
    (() =>
      verifyCurrentReleaseEvidence(
        options.project,
        options.sha,
        options.processMode,
        options.plan,
        'activation',
        {
          nodeStateRoot: options.nodeStateRoot,
          nodeProfileFile: options.nodeProfileFile,
        },
      ))
  );
}

/** A maintenance window's evidence must survive the fresh verification; losing it is a failed release. */
async function rereadMaintenanceEvidence(context: ReleaseRunContext): Promise<void> {
  const { databaseEvidence } = context;
  if (databaseEvidence.strategy !== 'maintenance') return;
  try {
    databaseEvidence.maintenance = await readDatabaseMaintenanceEvidence(context.options);
    if (!databaseEvidence.maintenance)
      throw new Error(
        'Database maintenance evidence disappeared after fresh verification',
      );
  } catch (error) {
    databaseEvidence.maintenance = null;
    if (!context.failedStage) context.failedStage = 'verify';
    context.failures.push(error);
    await recordMaintenanceFailure(context, error);
  }
}

/** A failure after activation: the first stage to fail names it, and a maintenance window records it. */
async function recordLateFailure(
  context: ReleaseRunContext,
  error: unknown,
): Promise<void> {
  await classifyFailure(context, error, context.failedStage ?? 'verify');
}

/**
 * A verified `auto` or `deploy`: sync the workspace, then schedule the cleanup and verify the
 * serving release from scratch side by side, and only then publish the runtime manifest.
 *
 * The manifest is published last because it declares the release serving, and only a release
 * that passed the fresh verification and left no failure behind may be declared so.
 */
async function finalizeVerifiedRelease(
  context: ReleaseRunContext,
  finalization: ReleaseFinalization | undefined,
): Promise<void> {
  const { options } = context;
  if (options.command === 'auto') await syncWorkspace(context);
  const verifyFresh = freshVerifier(context, finalization);
  const freshStartedAt = new Date();
  const [cleanupOutcome, verificationOutcome] = await Promise.allSettled([
    runStage(context, 'cleanup', 'Schedule release cleanup', async () => {
      await removeCandidateGateState(options);
      await removeCandidateGateHandoff(options);
      return scheduleReleaseGc(options);
    }),
    verifyFresh(),
  ]);
  const freshFinishedAt = new Date();
  await rereadMaintenanceEvidence(context);
  if (cleanupOutcome.status === 'fulfilled') {
    context.cleanupReport = cleanupOutcome.value;
  } else {
    context.failedStage = 'cleanup';
    context.failures.push(cleanupOutcome.reason);
  }
  if (verificationOutcome.status === 'fulfilled') {
    context.freshVerification = {
      sha: options.sha,
      startedAt: freshStartedAt.toISOString(),
      finishedAt: freshFinishedAt.toISOString(),
      durationMs: freshFinishedAt.getTime() - freshStartedAt.getTime(),
    };
    if (context.failures.length === 0) {
      try {
        await publishRuntimeManifest(context);
      } catch (error) {
        await recordLateFailure(context, error);
      }
    }
  } else {
    await recordLateFailure(context, verificationOutcome.reason);
  }
  await stopAvailabilityObserver(context, verificationOutcome.status === 'fulfilled');
}

/** Stops the availability measurement, recording what it saw; `passed` says whether the run held. */
async function stopAvailabilityObserver(
  context: ReleaseRunContext,
  passed: boolean,
): Promise<void> {
  const observer = context.availabilityObserver;
  if (!observer) return;
  context.availability = await observer.stop(passed);
  context.availabilityObserver = null;
}

/**
 * Any other end of a release but `prewarm`: a successful `rehearse` or `bootstrap` runs
 * cleanup in place, and a failed run schedules it, naming the release it abandoned so the
 * pin its own `running` attempt would hold is lifted.
 */
async function finalizeCleanupOnly(context: ReleaseRunContext): Promise<void> {
  const { options, layout } = context;
  await stopAvailabilityObserver(context, context.failures.length === 0);
  try {
    const failed = context.failures.length > 0;
    const gateState = failed ? await describeCandidateGateState(options) : null;
    if (gateState) operatorLine(gateState);
    const abandonedSha = failed ? await abandonedReleaseSha(options, layout) : undefined;
    context.cleanupReport = await runStage(
      context,
      'cleanup',
      failed ? 'Schedule release cleanup' : 'Release cleanup',
      async () => {
        if (!failed && options.command === 'bootstrap')
          await removeCandidateGateHandoff(options);
        return failed
          ? scheduleReleaseGc(options, abandonedSha)
          : cleanupReleases(options);
      },
    );
  } catch (error) {
    if (!context.failedStage) context.failedStage = 'cleanup';
    context.failures.push(error);
  }
}

/** Everything after the route and its failure classification: cleanup, fresh verification, availability. */
export async function finalizeRelease(
  context: ReleaseRunContext,
  finalization: ReleaseFinalization | undefined,
): Promise<void> {
  const { command } = context.options;
  if ((command === 'auto' || command === 'deploy') && context.failures.length === 0)
    await finalizeVerifiedRelease(context, finalization);
  else if (command !== 'prewarm') await finalizeCleanupOnly(context);
  if (context.failures.length > 0) {
    await stopAvailabilityObserver(context, false);
    recordPublicationFailure(context);
  }
}
