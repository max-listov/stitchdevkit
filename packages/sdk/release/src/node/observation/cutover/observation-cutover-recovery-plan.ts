import type { HostAppsCatalog } from '../../../host-apps/contract.ts';
import type { HostAppsIdentityCutoverReceipt } from '../../../host-apps/identity-cutover-contract.ts';
import {
  ObservationEventInputSchema,
  type ObservationJournalRecord,
} from '../observation-journal.ts';
import {
  NodeReleaseObservationEventSchema,
  NodeReleaseSourceEventSchema,
} from '../release-contract.ts';
import { digest, identityKey } from '../release-identity.ts';
import { referencesFor } from '../release-records.ts';
import type { IndexState } from '../release-state-schema.ts';
import { observationLineages } from './observation-cutover-history.ts';
import type { ObservationCutoverHistory } from './observation-cutover-history-contract.ts';
import type {
  ObservationCutoverRecoveryPreview,
  ObservationCutoverRecoveryRefusal,
} from './observation-cutover-recovery-contract.ts';

export type RecoveryPlan = {
  preview: Extract<ObservationCutoverRecoveryPreview, { status: 'ready' }>;
  state: IndexState;
};
const refused = (
  reason: ObservationCutoverRecoveryRefusal['reason'],
): ObservationCutoverRecoveryRefusal => ({ status: 'refused', reason });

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

export function planObservationCutoverRecovery(input: {
  catalog: HostAppsCatalog;
  state: IndexState;
  receipt: HostAppsIdentityCutoverReceipt;
  journal: ObservationJournalRecord[];
}): RecoveryPlan | ObservationCutoverRecoveryRefusal {
  const { receipt, catalog, journal } = input;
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
  const counts = {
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
  for (const [index, record] of state.records.entries()) {
    if (record.kind === 'event') {
      if (
        identityKey(record.event.identity) !== sourceKey ||
        record.runtimeRoot !== history.sourceRuntimeRoot ||
        !history.throughCursor ||
        record.event.ownerCursor > history.throughCursor ||
        record.runtimeRoot === lineage.runtimeRoot
      )
        continue;
      const owner = byCursor.get(record.event.ownerCursor);
      if (
        !owner ||
        digest(ObservationEventInputSchema.parse(owner)) !== digest(record.event.event)
      )
        return refused('source-record-invalid');
      record.runtimeRoot = lineage.runtimeRoot;
      counts.reboundEvents += 1;
      continue;
    }
    if (
      record.resolution ||
      record.reason !== 'source-identity-mismatch' ||
      !record.identity ||
      identityKey(record.identity) !== targetKey ||
      !record.firstAvailableOwnerCursor ||
      !history.throughCursor ||
      record.firstAvailableOwnerCursor > history.throughCursor
    )
      continue;
    const owner = byCursor.get(record.firstAvailableOwnerCursor);
    if (!owner || digest(owner.observation) !== sourceKey)
      return refused('source-record-invalid');
    const source = NodeReleaseSourceEventSchema.safeParse(
      ObservationEventInputSchema.parse(owner),
    );
    if (!source.success) return refused('source-record-invalid');
    const dedupeKey = digest({
      identity: source.data.observation,
      eventId: source.data.eventId,
    });
    const duplicateOf = eventKeys.get(dedupeKey);
    if (duplicateOf) {
      record.resolution = { receiptId: receipt.requestId, duplicateOf };
      counts.deduplicatedControls += 1;
    } else {
      const event = NodeReleaseObservationEventSchema.parse({
        schema: 'node-release-observation-event/v1',
        sequence: record.sequence,
        cursor: record.cursor,
        identity: source.data.observation,
        ownerCursor: owner.cursor,
        eventId: source.data.eventId,
        invocationId: source.data.invocationId,
        attemptId: source.data.attemptId,
        sha: source.data.sha,
        event: source.data,
        ...referencesFor(source.data, owner.cursor),
      });
      state.records[index] = {
        kind: 'event',
        dedupeKey,
        runtimeRoot: lineage.runtimeRoot,
        event,
        recovery: { receiptId: receipt.requestId, control: record },
      };
      eventKeys.set(dedupeKey, event.cursor);
      counts.repairedControls += 1;
    }
  }
  return {
    state,
    preview: {
      status: 'ready',
      receiptId: receipt.requestId,
      digest: digest({ catalog, state: input.state, receipt, journal }),
      counts,
      throughCursor: history.throughCursor,
      changes: digest(state) !== digest(input.state),
    },
  };
}
