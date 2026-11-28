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

export function appendControl(
  state: IndexState,
  input: Omit<
    z.input<typeof ControlRecordSchema>,
    'kind' | 'sequence' | 'cursor' | 'dedupeKey'
  >,
): boolean {
  const dedupeKey = digest(input);
  if (state.records.some((record) => record.dedupeKey === dedupeKey)) return false;
  const sequence = state.sequence + 1;
  const cursor = opaque('nro1', { sequence, dedupeKey });
  state.sequence = sequence;
  state.records.push(
    ControlRecordSchema.parse({ kind: 'control', sequence, cursor, dedupeKey, ...input }),
  );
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
): Promise<'appended' | 'duplicate' | 'refusal' | 'retained-refusal'> {
  const dedupeKey = digest({ identity: source.observation, eventId: source.eventId });
  const existing = state.records.find((record) => record.dedupeKey === dedupeKey);
  if (existing && existing.kind !== 'event')
    throw new Error('Node event identity names a control');
  const evidence = await readNodeReleaseSourceArtifact(stateRoot, dedupeKey);
  if (evidence?.source && evidence.source.digest !== sourceEvidence.digest) {
    const appended = appendControl(state, {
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
    });
    return appended ? 'refusal' : 'retained-refusal';
  }
  if ((existing && !evidence) || evidence?.status === 'unproven') {
    const appended = appendControl(state, {
      status: 'corrupt-record',
      identity: source.observation,
      reason: 'source-evidence-unproven',
      firstAvailableOwnerCursor: ownerCursor,
    });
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
  state.records.push({ kind: 'event', dedupeKey, runtimeRoot, event });
  return 'appended';
}

export function recordCursor(record: z.infer<typeof IndexRecordSchema>): string {
  return record.kind === 'event' ? record.event.cursor : record.cursor;
}
