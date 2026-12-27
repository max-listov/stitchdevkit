import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { readObservationJournalRecord } from '../observation/observation-journal.ts';
import { observationSourceDigest } from '../observation/observation-source-evidence.ts';
import { opaque } from '../observation/release-identity.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import {
  type NodeReleaseArtifactOrigin,
  NodeReleaseArtifactRelocationSchema,
} from '../read/read-inputs.ts';
import { readNodeReleaseSourceArtifact } from './source-artifacts.ts';

/** Old node addresses are resolved only with their retained, exact source and artifact binding. */
export async function resolveNodeReleaseArtifactRelocation(input: {
  state: IndexState;
  stateRoot: string;
  reference: string;
  prefix: 'nrr1' | 'nrl1';
  origin: NodeReleaseArtifactOrigin;
}) {
  const { state, stateRoot, reference, prefix, origin } = input;
  if (
    !state.expiredCursors.includes(origin.nodeCursor) ||
    !state.expiredReferences.includes(reference)
  )
    return null;
  if (
    opaque(prefix, {
      cursor: origin.nodeCursor,
      identity: origin.identity,
      owner: origin.eventId,
      digest: origin.artifactSha256,
    }) !== reference
  )
    return null;
  const record = state.records.find(
    (entry) =>
      entry.kind === 'event' &&
      entry.event.eventId === origin.eventId &&
      entry.event.ownerCursor === origin.ownerCursor &&
      canonicalJson(entry.event.identity) === canonicalJson(origin.identity),
  );
  if (record?.kind !== 'event') return null;
  const event = record.event.event;
  const artifactDigest =
    prefix === 'nrl1'
      ? event.eventType === 'release.lifecycle/v1' &&
        event.payload.logArtifact?.status === 'available'
        ? event.payload.logArtifact.reference.sha256
        : null
      : event.eventType === 'release.verified/v4'
        ? event.payload.receipt.sha256
        : null;
  if (artifactDigest !== origin.artifactSha256) return null;
  const evidence = await readNodeReleaseSourceArtifact(stateRoot, record.dedupeKey);
  if (!evidence?.source || evidence.source.digest !== origin.sourceDigest) return null;
  const owner = await readObservationJournalRecord({
    runtimeRoot: record.runtimeRoot,
    cursor: origin.ownerCursor,
  });
  if (
    owner.status !== 'ok' ||
    observationSourceDigest(owner.sourceRecord) !== origin.sourceDigest
  )
    return null;
  const toReference =
    prefix === 'nrl1' ? record.event.logReference : record.event.receiptReference;
  if (!toReference) return null;
  return {
    record,
    relocation: NodeReleaseArtifactRelocationSchema.parse({
      schema: 'node-release-artifact-relocation/v1',
      fromReference: reference,
      toReference,
      toNodeCursor: record.event.cursor,
      origin,
    }),
  };
}
