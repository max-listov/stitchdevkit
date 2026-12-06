import type { z } from 'zod';
import type { ReleaseObservationIdentity } from '../../../contract/observation.ts';
import {
  type DeploymentRetirementSchema,
  isCompletedDeploymentRetirement,
} from '../../../deployment/retirement.ts';
import type { HostAppsCatalog } from '../../../host-apps/contract.ts';
import type { HostAppsIdentityCutoverReceipt } from '../../../host-apps/identity-cutover-contract.ts';
import type { ObservationJournalRecord } from '../observation-event-input.ts';
import type { ObservationSourceRecord } from '../observation-source-evidence.ts';
import {
  NodeReleaseObservationEventSchema,
  type NodeReleaseSourceEventSchema,
} from '../release-contract.ts';
import { digest, identityKey } from '../release-identity.ts';
import { referencesFor } from '../release-records.ts';
import type { IndexState } from '../release-state-schema.ts';
import {
  projectObservationSourceRecord,
  statableProjectionDigests,
} from '../source-evidence-verification.ts';
import { observationLineages } from './observation-cutover-history.ts';
import type { ObservationCutoverHistory } from './observation-cutover-history-contract.ts';
import type {
  ObservationCutoverRecoveryPreview,
  ObservationCutoverRecoveryRefusal,
  ObservationRecoveryCounts,
} from './observation-cutover-recovery-contract.ts';
import type {
  ObservationRetiredSourceRecoveryPreview,
  ObservationRetiredSourceRecoveryRefusal,
} from './observation-retired-source-recovery-contract.ts';

export type RecoveredSourceArtifact = {
  dedupeKey: string;
  event: z.infer<typeof NodeReleaseSourceEventSchema>;
  sourceRecord: ObservationSourceRecord;
};

export type RecoveryPlan = {
  preview: Extract<ObservationCutoverRecoveryPreview, { status: 'ready' }>;
  state: IndexState;
  recoveredArtifacts: RecoveredSourceArtifact[];
};

export type RetiredSourceRecoveryPlan = {
  preview: Extract<ObservationRetiredSourceRecoveryPreview, { status: 'ready' }>;
  state: IndexState;
  recoveredArtifacts: RecoveredSourceArtifact[];
};

type IdentityMismatchRecoveryOutcome =
  | {
      status: 'ok';
      counts: ObservationRecoveryCounts;
      recoveredArtifacts: RecoveredSourceArtifact[];
    }
  | {
      status: 'refused';
      reason: 'source-record-invalid';
    };

const refused = (
  reason: ObservationCutoverRecoveryRefusal['reason'],
): ObservationCutoverRecoveryRefusal => ({ status: 'refused', reason });

const refusedRetiredSource = (
  reason: ObservationRetiredSourceRecoveryRefusal['reason'],
): ObservationRetiredSourceRecoveryRefusal => ({ status: 'refused', reason });

/** A receipt of the retired owner needs the retired owner's checkpoint, never an inferred timestamp boundary. */
function historyFor(
  receipt: HostAppsIdentityCutoverReceipt,
  state: IndexState,
): ObservationCutoverHistory | undefined {
  if (receipt.observationHistory) return receipt.observationHistory;
  const saved = state.cutoverHistory?.[receipt.requestId];
  if (saved?.receiptDigest === digest(receipt)) return saved;
  const source = state.checkpoints[identityKey(receipt.sourceIdentity)];
  if (!source || source.active || source.accepted || !source.ownerCursor)
    return undefined;
  return { sourceRuntimeRoot: source.runtimeRoot, throughCursor: source.ownerCursor };
}

/**
 * Repair proven `source-identity-mismatch` controls and rebind retained source events
 * up to `throughCursor`, keeping exact node sequences, cursors and raw source records.
 */
function applyIdentityMismatchRecovery(input: {
  state: IndexState;
  sourceKey: string;
  targetKey: string;
  sourceRuntimeRoot: string;
  targetRuntimeRoot: string;
  throughCursor: string | null;
  recoveryId: string;
  journal: readonly ObservationJournalRecord[];
  sourceRecords: readonly ObservationSourceRecord[];
}): IdentityMismatchRecoveryOutcome {
  const {
    state,
    sourceKey,
    targetKey,
    sourceRuntimeRoot,
    targetRuntimeRoot,
    throughCursor,
    recoveryId,
    journal,
    sourceRecords,
  } = input;
  if (sourceRecords.length !== journal.length)
    return { status: 'refused', reason: 'source-record-invalid' };
  const byCursor = new Map<string, ObservationJournalRecord>();
  const sourceByCursor = new Map<string, ObservationSourceRecord>();
  for (let index = 0; index < journal.length; index += 1) {
    const entry = journal[index];
    const sourceRecord = sourceRecords[index];
    if (!entry || !sourceRecord || sourceRecord.cursor !== entry.cursor)
      return { status: 'refused', reason: 'source-record-invalid' };
    byCursor.set(entry.cursor, entry);
    sourceByCursor.set(entry.cursor, sourceRecord);
  }
  const counts: ObservationRecoveryCounts = {
    retainedControls: state.records.filter((record) => record.kind === 'control').length,
    retainedEvents: state.records.filter((record) => record.kind === 'event').length,
    repairedControls: 0,
    deduplicatedControls: 0,
    reboundEvents: 0,
  };
  const eventKeys = new Map(
    state.records.flatMap((record) =>
      record.kind === 'event' ? [[record.dedupeKey, record.event.cursor]] : [],
    ),
  );
  const recoveredArtifacts: RecoveredSourceArtifact[] = [];
  for (const [index, record] of state.records.entries()) {
    if (record.kind === 'event') {
      if (
        identityKey(record.event.identity) !== sourceKey ||
        record.runtimeRoot !== sourceRuntimeRoot ||
        !throughCursor ||
        record.event.ownerCursor > throughCursor ||
        record.runtimeRoot === targetRuntimeRoot
      )
        continue;
      const sourceRecord = sourceByCursor.get(record.event.ownerCursor);
      if (
        !sourceRecord ||
        !statableProjectionDigests(sourceRecord).includes(digest(record.event.event))
      )
        return { status: 'refused', reason: 'source-record-invalid' };
      record.runtimeRoot = targetRuntimeRoot;
      counts.reboundEvents += 1;
      continue;
    }
    if (
      record.resolution ||
      record.reason !== 'source-identity-mismatch' ||
      !record.identity ||
      identityKey(record.identity) !== targetKey ||
      !record.firstAvailableOwnerCursor ||
      !throughCursor ||
      record.firstAvailableOwnerCursor > throughCursor
    )
      continue;
    const owner = byCursor.get(record.firstAvailableOwnerCursor);
    const sourceRecord = sourceByCursor.get(record.firstAvailableOwnerCursor);
    if (!owner || !sourceRecord || digest(owner.observation) !== sourceKey)
      return { status: 'refused', reason: 'source-record-invalid' };
    const projected = projectObservationSourceRecord(sourceRecord);
    if (!projected.success) return { status: 'refused', reason: 'source-record-invalid' };
    const dedupeKey = digest({
      identity: projected.data.observation,
      eventId: projected.data.eventId,
    });
    const duplicateOf = eventKeys.get(dedupeKey);
    if (duplicateOf) {
      record.resolution = { receiptId: recoveryId, duplicateOf };
      counts.deduplicatedControls += 1;
    } else {
      const event = NodeReleaseObservationEventSchema.parse({
        schema: 'node-release-observation-event/v1',
        sequence: record.sequence,
        cursor: record.cursor,
        identity: projected.data.observation,
        ownerCursor: owner.cursor,
        eventId: projected.data.eventId,
        invocationId: projected.data.invocationId,
        attemptId: projected.data.attemptId,
        sha: projected.data.sha,
        event: projected.data,
        ...referencesFor(projected.data, owner.cursor),
      });
      state.records[index] = {
        kind: 'event',
        dedupeKey,
        runtimeRoot: targetRuntimeRoot,
        event,
        recovery: { receiptId: recoveryId, control: record },
      };
      eventKeys.set(dedupeKey, event.cursor);
      recoveredArtifacts.push({ dedupeKey, event: projected.data, sourceRecord });
      counts.repairedControls += 1;
    }
  }
  return { status: 'ok', counts, recoveredArtifacts };
}

export function planObservationCutoverRecovery(input: {
  catalog: HostAppsCatalog;
  state: IndexState;
  receipt: HostAppsIdentityCutoverReceipt;
  journal: ObservationJournalRecord[];
  sourceRecords: ObservationSourceRecord[];
}): RecoveryPlan | ObservationCutoverRecoveryRefusal {
  const { receipt, catalog, journal, sourceRecords } = input;
  const state = structuredClone(input.state);
  const history = historyFor(receipt, state);
  if (!history) return refused('source-checkpoint-missing');
  const savedHistory = { ...history, receiptDigest: digest(receipt) };
  state.cutoverHistory = { ...state.cutoverHistory, [receipt.requestId]: savedHistory };
  const lineage = observationLineages(catalog, [receipt], state.cutoverHistory)[0];
  if (!lineage) return refused('receipt-not-current');
  const byCursor = new Map(journal.map((record) => [record.cursor, record]));
  const sourceKey = identityKey(receipt.sourceIdentity);
  const targetKey = identityKey(receipt.targetIdentity);
  if (!receipt.observationHistory) {
    const boundary = history.throughCursor
      ? byCursor.get(history.throughCursor)
      : undefined;
    if (
      !boundary ||
      digest(boundary.observation) !== sourceKey ||
      boundary.occurredAt > receipt.committedAt
    )
      return refused('history-unproven');
    for (const record of journal) {
      if (record.cursor > boundary.cursor) continue;
      if (
        digest(record.observation) !== sourceKey ||
        record.occurredAt > receipt.committedAt
      )
        return refused('history-unproven');
    }
  }
  const outcome = applyIdentityMismatchRecovery({
    state,
    sourceKey,
    targetKey,
    sourceRuntimeRoot: history.sourceRuntimeRoot,
    targetRuntimeRoot: lineage.runtimeRoot,
    throughCursor: history.throughCursor,
    recoveryId: receipt.requestId,
    journal,
    sourceRecords,
  });
  if (outcome.status !== 'ok') return refused(outcome.reason);
  return {
    state,
    recoveredArtifacts: outcome.recoveredArtifacts,
    preview: {
      status: 'ready',
      receiptId: receipt.requestId,
      digest: digest({ catalog, state: input.state, receipt, journal, sourceRecords }),
      counts: outcome.counts,
      throughCursor: history.throughCursor,
      changes: digest(state) !== digest(input.state),
    },
  };
}

export function planRetiredSourceObservationRecovery(input: {
  catalog: HostAppsCatalog;
  state: IndexState;
  retirement: z.infer<typeof DeploymentRetirementSchema>;
  sourceIdentity: ReleaseObservationIdentity;
  targetIdentity: ReleaseObservationIdentity;
  sourceRuntimeRoot: string;
  targetRuntimeRoot: string;
  throughCursor: string;
  recoveryId: string;
  journal: ObservationJournalRecord[];
  sourceRecords: ObservationSourceRecord[];
}): RetiredSourceRecoveryPlan | ObservationRetiredSourceRecoveryRefusal {
  const {
    catalog,
    retirement,
    sourceIdentity,
    targetIdentity,
    sourceRuntimeRoot,
    targetRuntimeRoot,
    throughCursor,
    recoveryId,
    journal,
    sourceRecords,
  } = input;
  const sourceKey = identityKey(sourceIdentity);
  const targetKey = identityKey(targetIdentity);
  if (!isCompletedDeploymentRetirement(retirement, sourceIdentity))
    return refusedRetiredSource('source-not-retired');
  const retiredAtMs = Date.parse(retirement.completedAt);
  const byCursor = new Map(journal.map((record) => [record.cursor, record]));
  const boundary = byCursor.get(throughCursor);
  if (
    !boundary ||
    digest(boundary.observation) !== sourceKey ||
    !(Date.parse(boundary.occurredAt) <= retiredAtMs)
  )
    return refusedRetiredSource('history-unproven');
  for (const record of journal) {
    if (record.cursor > boundary.cursor) continue;
    if (
      digest(record.observation) !== sourceKey ||
      !(Date.parse(record.occurredAt) <= retiredAtMs)
    )
      return refusedRetiredSource('history-unproven');
  }
  const state = structuredClone(input.state);
  const outcome = applyIdentityMismatchRecovery({
    state,
    sourceKey,
    targetKey,
    sourceRuntimeRoot,
    targetRuntimeRoot,
    throughCursor,
    recoveryId,
    journal,
    sourceRecords,
  });
  if (outcome.status !== 'ok') return refusedRetiredSource(outcome.reason);
  const { counts } = outcome;
  return {
    state,
    recoveredArtifacts: outcome.recoveredArtifacts,
    preview: {
      status: 'ready',
      sourceIdentity,
      targetIdentity,
      retirementReceiptDigest: digest(retirement),
      digest: digest({
        catalog,
        state: input.state,
        retirement,
        journal,
        sourceRecords,
        sourceIdentity,
        targetIdentity,
      }),
      counts,
      throughCursor,
      changes:
        counts.repairedControls > 0 ||
        counts.deduplicatedControls > 0 ||
        counts.reboundEvents > 0,
    },
  };
}
