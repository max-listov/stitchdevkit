import { captureRetainedNodeReleaseSources } from '../release/source-artifacts.ts';
import {
  historicalEventLineage,
  type observationLineages,
} from './cutover/observation-cutover-history.ts';
import { ObservationEventInputSchema } from './observation-event-input.ts';
import { readObservationJournalRecord } from './observation-journal.ts';
import type { ObservationSourceRecord } from './observation-source-evidence.ts';
import { digest, identityKey } from './release-identity.ts';
import type { IndexState } from './release-state-schema.ts';

/** Rebind a retained source only through committed owner history, then capture its original evidence. */
export async function rebindRetainedObservationSources(
  stateRoot: string,
  state: IndexState,
  /** `null` when every retained source has its evidence already. */
  acceptedProjections: ReadonlyMap<string, ObservationSourceRecord> | null,
  lineages: ReturnType<typeof observationLineages>,
): Promise<boolean> {
  let mutated = false;
  for (const [index, record] of state.records.entries()) {
    if (record.kind !== 'event') continue;
    const lineage = lineages.find(
      (entry) =>
        entry.history.sourceRuntimeRoot === record.runtimeRoot &&
        historicalEventLineage({
          lineages: [entry],
          runtimeRoot: entry.runtimeRoot,
          identity: record.event.identity,
          ownerCursor: record.event.ownerCursor,
        }),
    );
    if (lineage && record.runtimeRoot !== lineage.runtimeRoot) {
      const owner = await readObservationJournalRecord({
        runtimeRoot: lineage.runtimeRoot,
        cursor: record.event.ownerCursor,
      });
      if (
        owner.status === 'ok' &&
        digest(ObservationEventInputSchema.parse(owner.record)) ===
          digest(record.event.event)
      ) {
        /* A new object: the old one may be in the hands of a reader, and its text is known (`EncodedIndexRecords`). */
        state.records[index] = { ...record, runtimeRoot: lineage.runtimeRoot };
        mutated = true;
      }
    }
  }
  for (const lineage of lineages) {
    const source = state.checkpoints[identityKey(lineage.receipt.sourceIdentity)];
    if (
      source &&
      source.runtimeRoot === lineage.history.sourceRuntimeRoot &&
      source.accepted
    ) {
      source.accepted = false;
      mutated = true;
    }
  }
  if (acceptedProjections !== null)
    await captureRetainedNodeReleaseSources(stateRoot, state, acceptedProjections);
  return mutated;
}
