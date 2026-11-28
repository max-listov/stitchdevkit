import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../../src/fs-presence.ts';
import {
  readHostAppsCatalog,
  withHostAppsCatalogLock,
} from '../../../host-apps/catalog.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../../../host-apps/identity-cutover-contract.ts';
import { withObservationJournalLock } from '../observation-journal.ts';
import { readState, withObservationIndexLock, writeState } from '../release-state.ts';
import { readCutoverJournal } from './observation-cutover-history.ts';
import {
  type ObservationCutoverRecoveryExecuteRequest,
  ObservationCutoverRecoveryExecuteRequestSchema,
  type ObservationCutoverRecoveryPreview,
  type ObservationCutoverRecoveryRequest,
  ObservationCutoverRecoveryRequestSchema,
  type ObservationCutoverRecoveryResult,
} from './observation-cutover-recovery-contract.ts';
import {
  planObservationCutoverRecovery,
  type RecoveryPlan,
} from './observation-cutover-recovery-plan.ts';

type RecoveryLocation = { catalogFile: string; stateRoot: string };

async function withRecoveryPlan<T>(
  input: RecoveryLocation & { request: ObservationCutoverRecoveryRequest },
  action: (plan: RecoveryPlan) => Promise<T>,
): Promise<T | Exclude<ObservationCutoverRecoveryPreview, { status: 'ready' }>> {
  const request = ObservationCutoverRecoveryRequestSchema.parse(input.request);
  return withHostAppsCatalogLock(input.catalogFile, async () => {
    const receiptFile = path.join(
      path.dirname(input.catalogFile),
      'identity-cutovers',
      'receipts',
      `${request.receiptId}.json`,
    );
    const bytes = await readFile(receiptFile, 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (bytes === null) return { status: 'refused', reason: 'receipt-unavailable' };
    let raw: unknown;
    try {
      raw = JSON.parse(bytes);
    } catch {
      return { status: 'refused', reason: 'receipt-invalid' };
    }
    const parsed = HostAppsIdentityCutoverReceiptSchema.safeParse(raw);
    if (!parsed.success || parsed.data.requestId !== request.receiptId)
      return { status: 'refused', reason: 'receipt-invalid' };
    const receipt = parsed.data;
    const catalog = await readHostAppsCatalog(input.catalogFile);
    // Reject foreign receipts before taking a journal lock under their runtime root.
    if (
      !catalog.deployments.some(
        (deployment) =>
          deployment.runtimeRoot === receipt.targetRuntimeRoot &&
          deployment.identity.projectId === receipt.targetIdentity.projectId &&
          deployment.identity.deploymentId === receipt.targetIdentity.deploymentId &&
          deployment.identity.environment === receipt.targetIdentity.environment &&
          deployment.repositoryId === receipt.targetRepositoryId,
      ) ||
      catalog.revision < receipt.catalogRevision
    )
      return { status: 'refused', reason: 'receipt-not-current' };
    return withObservationJournalLock(receipt.targetRuntimeRoot, () =>
      withObservationIndexLock(input.stateRoot, async () => {
        const loaded = await readState(input.stateRoot);
        if (loaded.unknownKeys.length)
          return { status: 'refused', reason: 'state-newer-than-reader' };
        // tolerates: a journal that cannot be read in full; the recovery refuses as an invalid source record and acts on nothing it did not read.
        const journal = await readCutoverJournal(receipt.targetRuntimeRoot).catch(
          () => null,
        );
        if (!journal) return { status: 'refused', reason: 'source-record-invalid' };
        const plan = planObservationCutoverRecovery({
          catalog,
          state: loaded.state,
          receipt,
          journal,
        });
        return 'preview' in plan ? action(plan) : plan;
      }),
    );
  });
}

export async function previewObservationCutoverRecovery(
  input: RecoveryLocation & {
    request: ObservationCutoverRecoveryRequest;
  },
): Promise<ObservationCutoverRecoveryPreview> {
  return withRecoveryPlan(input, async (plan) => plan.preview);
}

export async function executeObservationCutoverRecovery(
  input: RecoveryLocation & {
    request: ObservationCutoverRecoveryExecuteRequest;
    beforeCommit?: () => Promise<void>;
  },
): Promise<ObservationCutoverRecoveryResult> {
  const request = ObservationCutoverRecoveryExecuteRequestSchema.parse(input.request);
  return withRecoveryPlan(
    { ...input, request: { receiptId: request.receiptId } },
    async (plan) => {
      if (!plan.preview.changes)
        return {
          status: 'unchanged',
          receiptId: request.receiptId,
          counts: plan.preview.counts,
        };
      if (plan.preview.digest !== request.expectedPreviewDigest)
        return { status: 'stale-preview' };
      await input.beforeCommit?.();
      await writeState(input.stateRoot, plan.state);
      return {
        status: 'recovered',
        receiptId: request.receiptId,
        counts: plan.preview.counts,
      };
    },
  );
}
