import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../../src/fs-presence.ts';
import {
  readHostAppsCatalog,
  withHostAppsCatalogLock,
} from '../../../host-apps/catalog.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../../../host-apps/identity-cutover-contract.ts';
import {
  readNodeReleaseSourceArtifact,
  writeNodeReleaseSourceArtifact,
} from '../../release/source-artifacts.ts';
import { withObservationJournalLock } from '../observation-journal.ts';
import {
  type NodeReleaseSourceEvidence,
  NodeReleaseSourceEvidenceSchema,
  type ObservationSourceEvidence,
  observationSourceEvidence,
} from '../observation-source-evidence.ts';
import { digest } from '../release-identity.ts';
import { readState, withObservationIndexLock, writeState } from '../release-state.ts';
import { statableProjectionDigests } from '../source-evidence-verification.ts';
import { readCutoverJournalWithSources } from './observation-cutover-history.ts';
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
  type RecoveredSourceArtifact,
  type RecoveryPlan,
} from './observation-cutover-recovery-plan.ts';

type RecoveryLocation = { catalogFile: string; stateRoot: string };

type PreparedSourceArtifactWrite = {
  dedupeKey: string;
  evidence: NodeReleaseSourceEvidence;
};

const SOURCE_ARTIFACT_CONCURRENCY = 24;

async function prepareOneRecoveredSourceArtifact(
  stateRoot: string,
  item: RecoveredSourceArtifact,
): Promise<
  | { status: 'write'; write: PreparedSourceArtifactWrite }
  | { status: 'skip' }
  | { status: 'conflict' }
> {
  let expectedSource: ObservationSourceEvidence;
  let existing: NodeReleaseSourceEvidence | null;
  try {
    expectedSource = observationSourceEvidence(item.sourceRecord);
    existing = await readNodeReleaseSourceArtifact(stateRoot, item.dedupeKey);
  } catch {
    return { status: 'conflict' };
  }
  if (!existing) {
    return {
      status: 'write',
      write: {
        dedupeKey: item.dedupeKey,
        evidence: NodeReleaseSourceEvidenceSchema.parse({
          status: 'available',
          source: expectedSource,
          acceptedProjectionDigest: digest(item.event),
          provenance: 'captured',
        }),
      },
    };
  }
  if (existing.source?.digest !== expectedSource.digest) {
    return { status: 'conflict' };
  }
  if (existing.status === 'unproven') {
    return {
      status: 'write',
      write: {
        dedupeKey: item.dedupeKey,
        evidence: NodeReleaseSourceEvidenceSchema.parse({
          status: 'available',
          source: expectedSource,
          acceptedProjectionDigest: digest(item.event),
          provenance: 'reconstructed',
        }),
      },
    };
  }
  if (
    !statableProjectionDigests(expectedSource.record).includes(
      existing.acceptedProjectionDigest,
    )
  ) {
    return { status: 'conflict' };
  }
  return { status: 'skip' };
}

/**
 * Validate every recovered record against any existing immutable source-evidence artifact
 * before writing anything to disk. Any digest conflict or corrupt existing artifact refuses
 * cleanly before `beforeCommit` and before mutating either `source-evidence/` or `index.json`.
 */
export async function prepareRecoveredSourceArtifacts(
  stateRoot: string,
  artifacts: readonly RecoveredSourceArtifact[],
): Promise<
  { status: 'ok'; writes: PreparedSourceArtifactWrite[] } | { status: 'conflict' }
> {
  if (artifacts.length === 0) return { status: 'ok', writes: [] };
  const prepared: Array<PreparedSourceArtifactWrite | null> = Array.from(
    { length: artifacts.length },
    () => null,
  );
  let nextIndex = 0;
  let conflicted = false;
  const workerCount = Math.min(SOURCE_ARTIFACT_CONCURRENCY, artifacts.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!conflicted && nextIndex < artifacts.length) {
        const index = nextIndex;
        nextIndex += 1;
        const item = artifacts[index];
        if (!item) return;
        const outcome = await prepareOneRecoveredSourceArtifact(stateRoot, item);
        if (outcome.status === 'conflict') {
          conflicted = true;
          return;
        }
        if (outcome.status === 'write') prepared[index] = outcome.write;
      }
    }),
  );
  if (conflicted) return { status: 'conflict' };
  const writes: PreparedSourceArtifactWrite[] = [];
  for (const write of prepared) {
    if (write !== null) writes.push(write);
  }
  return { status: 'ok', writes };
}

/** Atomically persist prepared source-evidence artifacts under the observation index lock. */
export async function persistPreparedSourceArtifacts(
  stateRoot: string,
  writes: readonly PreparedSourceArtifactWrite[],
): Promise<void> {
  if (writes.length === 0) return;
  await mkdirExactMode(path.join(stateRoot, 'source-evidence'), {
    mode: 0o750,
    recursive: true,
  });
  let nextIndex = 0;
  const failure: { captured?: { reason: unknown } } = {};
  const workerCount = Math.min(SOURCE_ARTIFACT_CONCURRENCY, writes.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (failure.captured === undefined && nextIndex < writes.length) {
        const index = nextIndex;
        nextIndex += 1;
        const item = writes[index];
        if (!item) return;
        try {
          await writeNodeReleaseSourceArtifact(stateRoot, item.dedupeKey, item.evidence);
        } catch (reason) {
          failure.captured ??= { reason };
          return;
        }
      }
    }),
  );
  if (failure.captured !== undefined) throw failure.captured.reason;
}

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
        const journalRead = await readCutoverJournalWithSources(
          receipt.targetRuntimeRoot,
        ).catch(() => null);
        if (!journalRead) return { status: 'refused', reason: 'source-record-invalid' };
        const plan = planObservationCutoverRecovery({
          catalog,
          state: loaded.state,
          receipt,
          journal: journalRead.records,
          sourceRecords: journalRead.sourceRecords,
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
  return withRecoveryPlan<ObservationCutoverRecoveryPreview>(input, async (plan) => {
    const prepared = await prepareRecoveredSourceArtifacts(
      input.stateRoot,
      plan.recoveredArtifacts,
    );
    if (prepared.status !== 'ok')
      return { status: 'refused', reason: 'source-record-invalid' };
    return plan.preview;
  });
}

export async function executeObservationCutoverRecovery(
  input: RecoveryLocation & {
    request: ObservationCutoverRecoveryExecuteRequest;
    beforeCommit?: () => Promise<void>;
  },
): Promise<ObservationCutoverRecoveryResult> {
  const request = ObservationCutoverRecoveryExecuteRequestSchema.parse(input.request);
  return withRecoveryPlan<ObservationCutoverRecoveryResult>(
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
      const prepared = await prepareRecoveredSourceArtifacts(
        input.stateRoot,
        plan.recoveredArtifacts,
      );
      if (prepared.status !== 'ok')
        return { status: 'refused', reason: 'source-record-invalid' };
      await input.beforeCommit?.();
      await persistPreparedSourceArtifacts(input.stateRoot, prepared.writes);
      await writeState(input.stateRoot, plan.state);
      return {
        status: 'recovered',
        receiptId: request.receiptId,
        counts: plan.preview.counts,
      };
    },
  );
}
