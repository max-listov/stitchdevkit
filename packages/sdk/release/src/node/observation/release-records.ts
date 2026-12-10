import type { z } from 'zod';
import {
  persistNodeReleaseSourceArtifact,
  readNodeReleaseSourceArtifact,
} from '../release/source-artifacts.ts';
import type { ObservationSourceEvidence } from './observation-source-evidence.ts';
import {
  NodeReleaseObservationEventSchema,
  type NodeReleaseSourceEventSchema,
} from './release-contract.ts';
import { digest, opaque } from './release-identity.ts';
import {
  ControlRecordSchema,
  type IndexRecordSchema,
  type IndexState,
} from './release-state-schema.ts';

export type RecordDedupeIndex = Map<string, IndexState['records'][number]>;

/** Build a first-match dedupeKey index over retained records to avoid O(N²) scans during reconcile. */
export function indexRecordsByDedupeKey(state: IndexState): RecordDedupeIndex {
  const index: RecordDedupeIndex = new Map();
  for (const record of state.records) {
    if (!index.has(record.dedupeKey)) index.set(record.dedupeKey, record);
  }
  return index;
}

export function appendControl(
  state: IndexState,
  input: Omit<
    z.input<typeof ControlRecordSchema>,
    'kind' | 'sequence' | 'cursor' | 'dedupeKey'
  >,
  recordsByDedupeKey?: RecordDedupeIndex,
): boolean {
  const dedupeKey = digest(input);
  if (
    recordsByDedupeKey
      ? recordsByDedupeKey.has(dedupeKey)
      : state.records.some((record) => record.dedupeKey === dedupeKey)
  ) {
    return false;
  }
  const sequence = state.sequence + 1;
  const cursor = opaque('nro1', { sequence, dedupeKey });
  state.sequence = sequence;
  const record = ControlRecordSchema.parse({
    kind: 'control',
    sequence,
    cursor,
    dedupeKey,
    ...input,
  });
  state.records.push(record);
  recordsByDedupeKey?.set(dedupeKey, record);
  return true;
}

export function referencesFor(
  event: z.infer<typeof NodeReleaseSourceEventSchema>,
  ownerCursor: string,
) {
  const receiptReference =
    event.eventType === 'release.verified/v4'
      ? opaque('nrr1', {
          ownerCursor,
          identity: event.observation,
          owner: event.eventId,
          digest: event.payload.receipt.sha256,
        })
      : null;
  const logReference =
    event.eventType === 'release.lifecycle/v1' &&
    event.payload.logArtifact?.status === 'available'
      ? opaque('nrl1', {
          ownerCursor,
          identity: event.observation,
          owner: event.eventId,
          digest: event.payload.logArtifact.reference.sha256,
        })
      : null;
  return { receiptReference, logReference };
}

export async function appendEvent(
  state: IndexState,
  runtimeRoot: string,
  ownerCursor: string,
  source: z.infer<typeof NodeReleaseSourceEventSchema>,
  sourceEvidence: ObservationSourceEvidence,
  stateRoot: string,
  recordsByDedupeKey?: RecordDedupeIndex,
): Promise<'appended' | 'duplicate' | 'refusal' | 'retained-refusal'> {
  const dedupeKey = digest({ identity: source.observation, eventId: source.eventId });
  const existing = recordsByDedupeKey
    ? recordsByDedupeKey.get(dedupeKey)
    : state.records.find((record) => record.dedupeKey === dedupeKey);
  if (existing && existing.kind !== 'event')
    throw new Error('Node event identity names a control');
  const evidence = await readNodeReleaseSourceArtifact(stateRoot, dedupeKey);
  if (evidence?.source && evidence.source.digest !== sourceEvidence.digest) {
    const appended = appendControl(
      state,
      {
        status: 'corrupt-record',
        identity: source.observation,
        reason: 'source-evidence-collision',
        firstAvailableOwnerCursor: ownerCursor,
        collision: {
          eventId: source.eventId,
          acceptedDigest: evidence.source.digest,
          receivedDigest: sourceEvidence.digest,
          acceptedOwnerCursor: evidence.source.ownerCursor,
          receivedOwnerCursor: ownerCursor,
        },
      },
      recordsByDedupeKey,
    );
    return appended ? 'refusal' : 'retained-refusal';
  }
  if ((existing && !evidence) || evidence?.status === 'unproven') {
    const appended = appendControl(
      state,
      {
        status: 'corrupt-record',
        identity: source.observation,
        reason: 'source-evidence-unproven',
        firstAvailableOwnerCursor: ownerCursor,
      },
      recordsByDedupeKey,
    );
    return appended ? 'refusal' : 'retained-refusal';
  }
  if (existing) {
    state.duplicates += 1;
    return 'duplicate';
  }
  const sequence = state.sequence + 1;
  const cursor = opaque('nro1', { sequence, dedupeKey });
  const references = referencesFor(source, ownerCursor);
  const event = NodeReleaseObservationEventSchema.parse({
    schema: 'node-release-observation-event/v1',
    sequence,
    cursor,
    identity: source.observation,
    ownerCursor,
    eventId: source.eventId,
    invocationId: source.invocationId,
    attemptId: source.attemptId,
    sha: source.sha,
    event: source,
    ...references,
  });
  await persistNodeReleaseSourceArtifact(stateRoot, dedupeKey, {
    status: 'available',
    source: sourceEvidence,
    acceptedProjectionDigest: digest(source),
    provenance: 'captured',
  });
  state.sequence = sequence;
  const record: IndexState['records'][number] = {
    kind: 'event',
    dedupeKey,
    runtimeRoot,
    event,
  };
  state.records.push(record);
  recordsByDedupeKey?.set(dedupeKey, record);
  return 'appended';
}

export function recordCursor(record: z.infer<typeof IndexRecordSchema>): string {
  return record.kind === 'event' ? record.event.cursor : record.cursor;
}
