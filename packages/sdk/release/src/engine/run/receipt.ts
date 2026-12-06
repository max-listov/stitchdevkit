import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sourceNotCaptured } from '../../release/content-contract.ts';
import { bindReleaseIntentEvidence } from '../../release/intent-evidence.ts';
import { appendVerifiedReleaseEventFromReceipt } from '../../release/verified-release-event.ts';
import { errorRecordText } from '../error-record.ts';
import { ReleaseVerificationSchema } from '../evidence-schema.ts';
import { readReleaseMetadata } from '../metadata.ts';
import { retainedProductRelease } from '../product-release.ts';
import { writeReleaseLifecycleReceipt } from '../receipt.ts';
import type { ReleaseRunContext } from './context.ts';
import { accountedPrepareOperations } from './prepare-operations.ts';

/**
 * The lifecycle receipt of a verified `auto` or `deploy`, then its journal event.
 *
 * Everything the receipt claims must already be on the context: a release that reached
 * verification without a candidate digest, a plan, a cleanup report, a fresh verification or
 * gate evidence is refused rather than receipted. The journal event is derived from the
 * receipt and fail-open: its failure is carried on the attempt.
 */
export async function writeVerifiedReceipt(
  context: ReleaseRunContext,
  command: 'auto' | 'deploy',
): Promise<void> {
  const { options, layout, stageLog } = context;
  const { candidateDigest, cleanupReport, freshVerification, gateEvidence } = context;
  if (
    !candidateDigest ||
    !options.plan ||
    !cleanupReport ||
    !freshVerification ||
    !gateEvidence
  ) {
    throw new Error('Verified release is missing candidate evidence');
  }
  await writeReleaseLifecycleReceipt(layout.lifecycleReceiptPath, {
    releaseContent:
      (await readReleaseMetadata(layout)).releaseContent ?? sourceNotCaptured(),
    verificationReport: ReleaseVerificationSchema.parse(
      JSON.parse(
        await readFile(
          path.join(layout.stateRoot, options.project.verificationReportFile),
          'utf8',
        ),
      ),
    ),
    ...(options.project.productRelease
      ? { productRelease: await retainedProductRelease(options) }
      : {}),
    schemaVersion: 3,
    attemptId: context.attemptId,
    prepareOperations: accountedPrepareOperations(context),
    prepareCommands: stageLog?.stageCommandWork('prepare') ?? {
      count: 0,
      totalDurationMs: 0,
      totalWaitMs: 0,
    },
    invocationId: options.invocationId ?? null,
    ...(options.actor ? { actor: options.actor } : {}),
    ...(context.attemptNumber !== undefined
      ? { attemptNumber: context.attemptNumber }
      : {}),
    ...(options.operatorTiming ? { operatorTiming: options.operatorTiming } : {}),
    observation: context.observation,
    availability: context.availability,
    command,
    status: 'verified',
    sha: options.sha,
    previousSha: context.previousSha,
    candidateDigest,
    servingDigest: context.servingDigest,
    publication: options.publication ?? null,
    candidateReused: context.candidateReused,
    candidateSealReused: context.candidateSealReused,
    runtimePublication: context.runtimePublication,
    plan: options.plan,
    database: context.databaseEvidence,
    content: context.contentEvidence,
    contentProgress: context.contentProgress,
    gateEvidence,
    processActivation: context.processActivation ?? null,
    releaseIntent: bindReleaseIntentEvidence({
      declaration: options.releaseIntent,
      relation: 'delivered',
      invocationId: options.invocationId,
      attemptId: context.attemptId,
      sha: options.sha,
      changeSetDigest: candidateDigest,
    }),
    plannedStages: context.plannedStages,
    stages: context.stageTimings,
    cleanup: cleanupReport,
    freshVerification,
    workspace: context.workspaceOutcome,
    coldPrepare: context.coldPrepare,
    prepareCache: context.prepareCacheEvidence,
    slowestCommands: stageLog?.slowestCommands() ?? [],
    gateCaches: context.gateCacheHits,
    buildCaches: context.buildCacheHits,
    buildInputFingerprints: context.buildInputFingerprints,
    invocationIndexFailure: context.invocationIndexFailure,
    observationFailure: context.observationFailure,
    logArtifacts: context.logArtifacts,
    artifactOperations: context.artifactOperations,
    verifiedAt: new Date().toISOString(),
  });
  try {
    await appendVerifiedReleaseEventFromReceipt({
      runtimeRoot: layout.runtimeRoot,
      receiptPath: layout.lifecycleReceiptPath,
    });
  } catch (error) {
    context.observationFailure = {
      detail: errorRecordText(error),
      observedAt: new Date().toISOString(),
    };
  }
}
