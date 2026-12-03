import path from 'node:path';
import {
  DeploymentRetirementCorruptError,
  isCompletedDeploymentRetirement,
  readDeploymentRetirement,
} from '../../../deployment/retirement.ts';
import {
  readHostAppsCatalog,
  withHostAppsCatalogLock,
} from '../../../host-apps/catalog.ts';
import { withObservationJournalLock } from '../observation-journal.ts';
import { identityKey } from '../release-identity.ts';
import { readState, withObservationIndexLock, writeState } from '../release-state.ts';
import { readCutoverJournalWithSources } from './observation-cutover-history.ts';
import {
  persistPreparedSourceArtifacts,
  prepareRecoveredSourceArtifacts,
} from './observation-cutover-recovery.ts';
import {
  planRetiredSourceObservationRecovery,
  type RetiredSourceRecoveryPlan,
} from './observation-cutover-recovery-plan.ts';
import {
  type ObservationRetiredSourceRecoveryExecuteRequest,
  ObservationRetiredSourceRecoveryExecuteRequestSchema,
  type ObservationRetiredSourceRecoveryPreview,
  type ObservationRetiredSourceRecoveryRequest,
  ObservationRetiredSourceRecoveryRequestSchema,
  type ObservationRetiredSourceRecoveryResult,
} from './observation-retired-source-recovery-contract.ts';

type RecoveryLocation = { catalogFile: string; stateRoot: string };

/** Deterministic placeholder UUID used only while planning a read-only preview. */
const PREVIEW_RECOVERY_ID = '00000000-0000-4000-8000-000000000000';

async function withRetiredSourceRecoveryPlan<T>(
  input: RecoveryLocation & {
    request: ObservationRetiredSourceRecoveryRequest;
    recoveryId: string;
  },
  action: (plan: RetiredSourceRecoveryPlan) => Promise<T>,
): Promise<T | Exclude<ObservationRetiredSourceRecoveryPreview, { status: 'ready' }>> {
  const request = ObservationRetiredSourceRecoveryRequestSchema.parse(input.request);
  const sourceKey = identityKey(request.sourceIdentity);
  const targetKey = identityKey(request.targetIdentity);
  if (sourceKey === targetKey) return { status: 'refused', reason: 'same-identity' };
  return withHostAppsCatalogLock(input.catalogFile, async () => {
    const catalog = await readHostAppsCatalog(input.catalogFile);
    const target = catalog.deployments.find(
      (deployment) => identityKey(deployment.identity) === targetKey,
    );
    if (!target) return { status: 'refused', reason: 'target-not-in-catalog' };
    if (
      catalog.deployments.some(
        (deployment) => identityKey(deployment.identity) === sourceKey,
      )
    )
      return { status: 'refused', reason: 'source-still-in-catalog' };
    let receipt: Awaited<ReturnType<typeof readDeploymentRetirement>>;
    try {
      receipt = await readDeploymentRetirement(
        path.dirname(input.catalogFile),
        request.sourceIdentity,
      );
    } catch (error) {
      if (error instanceof DeploymentRetirementCorruptError)
        return { status: 'refused', reason: 'retirement-invalid' };
      throw error;
    }
    if (!isCompletedDeploymentRetirement(receipt, request.sourceIdentity))
      return { status: 'refused', reason: 'source-not-retired' };
    return withObservationJournalLock(target.runtimeRoot, () =>
      withObservationIndexLock(input.stateRoot, async () => {
        const loaded = await readState(input.stateRoot);
        if (loaded.unknownKeys.length > 0)
          return { status: 'refused', reason: 'state-newer-than-reader' };
        const sourceCheckpoint = loaded.state.checkpoints[sourceKey];
        if (
          !sourceCheckpoint ||
          sourceCheckpoint.active ||
          sourceCheckpoint.accepted ||
          sourceCheckpoint.ownerCursor === null
        )
          return { status: 'refused', reason: 'source-checkpoint-missing' };
        const resolvedTargetRoot = path.resolve(target.runtimeRoot);
        const targetCheckpoint = loaded.state.checkpoints[targetKey];
        if (
          !targetCheckpoint ||
          targetCheckpoint.runtimeRoot !== resolvedTargetRoot ||
          targetCheckpoint.ownerCursor === null ||
          targetCheckpoint.ownerCursor < sourceCheckpoint.ownerCursor
        )
          return { status: 'refused', reason: 'target-checkpoint-behind' };
        // tolerates: a journal that cannot be read in full; recovery refuses as an invalid source record and acts on nothing it did not read.
        const journalRead = await readCutoverJournalWithSources(target.runtimeRoot).catch(
          () => null,
        );
        if (!journalRead) return { status: 'refused', reason: 'source-record-invalid' };
        const plan = planRetiredSourceObservationRecovery({
          catalog,
          state: loaded.state,
          retirement: receipt,
          sourceIdentity: request.sourceIdentity,
          targetIdentity: request.targetIdentity,
          sourceRuntimeRoot: sourceCheckpoint.runtimeRoot,
          targetRuntimeRoot: resolvedTargetRoot,
          throughCursor: sourceCheckpoint.ownerCursor,
          recoveryId: input.recoveryId,
          journal: journalRead.records,
          sourceRecords: journalRead.sourceRecords,
        });
        return 'preview' in plan ? action(plan) : plan;
      }),
    );
  });
}

export async function previewRetiredSourceObservationRecovery(
  input: RecoveryLocation & {
    request: ObservationRetiredSourceRecoveryRequest;
  },
): Promise<ObservationRetiredSourceRecoveryPreview> {
  return withRetiredSourceRecoveryPlan<ObservationRetiredSourceRecoveryPreview>(
    { ...input, recoveryId: PREVIEW_RECOVERY_ID },
    async (plan) => {
      const prepared = await prepareRecoveredSourceArtifacts(
        input.stateRoot,
        plan.recoveredArtifacts,
      );
      if (prepared.status !== 'ok')
        return { status: 'refused', reason: 'source-evidence-conflict' };
      return plan.preview;
    },
  );
}

export async function executeRetiredSourceObservationRecovery(
  input: RecoveryLocation & {
    request: ObservationRetiredSourceRecoveryExecuteRequest;
    beforeCommit?: () => Promise<void>;
  },
): Promise<ObservationRetiredSourceRecoveryResult> {
  const request = ObservationRetiredSourceRecoveryExecuteRequestSchema.parse(
    input.request,
  );
  return withRetiredSourceRecoveryPlan<ObservationRetiredSourceRecoveryResult>(
    {
      ...input,
      request: {
        sourceIdentity: request.sourceIdentity,
        targetIdentity: request.targetIdentity,
      },
      recoveryId: request.requestId,
    },
    async (plan) => {
      if (!plan.preview.changes)
        return {
          status: 'unchanged',
          requestId: request.requestId,
          counts: plan.preview.counts,
        };
      if (plan.preview.digest !== request.expectedPreviewDigest)
        return { status: 'stale-preview' };
      const prepared = await prepareRecoveredSourceArtifacts(
        input.stateRoot,
        plan.recoveredArtifacts,
      );
      if (prepared.status !== 'ok')
        return { status: 'refused', reason: 'source-evidence-conflict' };
      await input.beforeCommit?.();
      await persistPreparedSourceArtifacts(input.stateRoot, prepared.writes);
      await writeState(input.stateRoot, plan.state);
      return {
        status: 'recovered',
        requestId: request.requestId,
        counts: plan.preview.counts,
      };
    },
  );
}
