import { constants } from 'node:fs';
import { open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { readObservationJournalRecord } from '../observation/observation-journal.ts';
import {
  type NodeReleaseSourceEvidence,
  NodeReleaseSourceEvidenceSchema,
  type ObservationSourceEvidence,
  type ObservationSourceRecord,
  observationSourceEvidence,
} from '../observation/observation-source-evidence.ts';
import { digest } from '../observation/release-identity.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import { statableProjectionDigests } from '../observation/source-evidence-verification.ts';

const SourceArtifactSchema = z.strictObject({
  schema: z.literal('node-release-source-artifact/v1'),
  dedupeKey: Sha256HexSchema,
  evidence: NodeReleaseSourceEvidenceSchema,
});
const MAX_SOURCE_ARTIFACT_BYTES = 64 * 1024 * 1024;

function artifactFile(stateRoot: string, dedupeKey: string): string {
  return path.join(
    stateRoot,
    'source-evidence',
    `${Sha256HexSchema.parse(dedupeKey)}.json`,
  );
}

/** The immutable artifact survives writers that know only the derived index. */
export async function readNodeReleaseSourceArtifact(
  stateRoot: string,
  dedupeKey: string,
): Promise<NodeReleaseSourceEvidence | null> {
  const handle = await open(
    artifactFile(stateRoot, dedupeKey),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_SOURCE_ARTIFACT_BYTES)
      throw new Error('Node source evidence artifact is not a bounded regular file');
    const artifact = SourceArtifactSchema.parse(
      JSON.parse(await handle.readFile('utf8')),
    );
    if (artifact.dedupeKey !== dedupeKey)
      throw new Error('Node source evidence artifact identity mismatch');
    const source = artifact.evidence.source;
    if (
      source &&
      digest({ identity: source.identity, eventId: source.record.eventId }) !== dedupeKey
    )
      throw new Error('Node source evidence artifact event identity mismatch');
    return artifact.evidence;
  } finally {
    await handle.close();
  }
}

/** Atomically write one validated `node-release-source-artifact/v1` file under the shared index lock. */
export async function writeNodeReleaseSourceArtifact(
  stateRoot: string,
  dedupeKey: string,
  evidence: NodeReleaseSourceEvidence,
): Promise<NodeReleaseSourceEvidence> {
  const validatedKey = Sha256HexSchema.parse(dedupeKey);
  const validatedEvidence = NodeReleaseSourceEvidenceSchema.parse(evidence);
  const target = artifactFile(stateRoot, validatedKey);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(
    target,
    `${canonicalJson({
      schema: 'node-release-source-artifact/v1',
      dedupeKey: validatedKey,
      evidence: validatedEvidence,
    })}\n`,
    { mode: 0o644 },
  );
  return validatedEvidence;
}

/** Called under the shared index lock; the first source and projection remain authoritative. */
export async function persistNodeReleaseSourceArtifact(
  stateRoot: string,
  dedupeKey: string,
  evidence: NodeReleaseSourceEvidence,
): Promise<NodeReleaseSourceEvidence> {
  const candidate = NodeReleaseSourceEvidenceSchema.parse(evidence);
  const existing = await readNodeReleaseSourceArtifact(stateRoot, dedupeKey);
  if (existing) {
    if (existing.source?.digest !== candidate.source?.digest)
      throw new Error('Node source evidence artifact collision');
    return existing;
  }
  return await writeNodeReleaseSourceArtifact(stateRoot, dedupeKey, candidate);
}

/**
 * A verdict of `unproven` is the verdict of the node that wrote it, not of the record: it was
 * reached by the projection that node had. When the projection of this release reproduces what the
 * node accepted, the artifact becomes `available`, with the source it already holds. Nothing goes
 * the other way, and a different source is never accepted here.
 */
async function reviewUnprovenNodeReleaseSourceArtifact(
  stateRoot: string,
  dedupeKey: string,
  accepted: ObservationSourceRecord | undefined,
): Promise<void> {
  const held = await readNodeReleaseSourceArtifact(stateRoot, dedupeKey);
  if (held?.status !== 'unproven' || !held.source || !accepted) return;
  if (!statableProjectionDigests(held.source.record).includes(digest(accepted))) return;
  await writeNodeReleaseSourceArtifact(stateRoot, dedupeKey, {
    status: 'available',
    source: held.source,
    acceptedProjectionDigest: digest(accepted),
    provenance: 'reconstructed',
  });
}

function retainedNodeReleaseSourceEvidence(input: {
  source: ObservationSourceEvidence;
  acceptedProjection: unknown;
  projectionMatches: boolean;
}): NodeReleaseSourceEvidence {
  return input.projectionMatches
    ? {
        status: 'available',
        source: input.source,
        acceptedProjectionDigest: digest(input.acceptedProjection),
        provenance: 'reconstructed',
      }
    : {
        status: 'unproven',
        reason: 'projection-mismatch',
        source: input.source,
        acceptedProjectionDigest: digest(input.acceptedProjection),
      };
}

/** Recover only an exactly reproduced projection; absence never becomes a guessed hash. */
export async function captureRetainedNodeReleaseSources(
  stateRoot: string,
  state: IndexState,
  acceptedProjections: ReadonlyMap<string, ObservationSourceRecord>,
): Promise<void> {
  const directory = path.join(stateRoot, 'source-evidence');
  const names = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const captured = new Set(names);
  for (const record of state.records) {
    if (record.kind !== 'event') continue;
    if (captured.has(`${record.dedupeKey}.json`)) {
      await reviewUnprovenNodeReleaseSourceArtifact(
        stateRoot,
        record.dedupeKey,
        acceptedProjections.get(record.dedupeKey),
      );
      continue;
    }
    const owner = await readObservationJournalRecord({
      runtimeRoot: record.runtimeRoot,
      cursor: record.event.ownerCursor,
    });
    const accepted = acceptedProjections.get(record.dedupeKey);
    const source =
      owner.status === 'ok' ? observationSourceEvidence(owner.sourceRecord) : null;
    const belongs =
      source &&
      digest(source.identity) === digest(record.event.identity) &&
      source.record.eventId === record.event.eventId &&
      source.record.sha === record.event.sha &&
      source.record.invocationId === record.event.invocationId &&
      source.record.attemptId === record.event.attemptId;
    // A retired root can become readable through a later verified cutover. Do not
    // freeze the temporary absence as the first authoritative artifact.
    if (!belongs || !source || !accepted) continue;
    const evidence = retainedNodeReleaseSourceEvidence({
      source,
      acceptedProjection: accepted,
      projectionMatches: statableProjectionDigests(source.record).includes(
        digest(accepted),
      ),
    });
    await persistNodeReleaseSourceArtifact(stateRoot, record.dedupeKey, evidence);
  }
}

/** Retention belongs to the same index lock and cannot remove a retained event's proof. */
export async function pruneNodeReleaseSourceArtifacts(
  stateRoot: string,
  expiredKeys: ReadonlySet<string>,
): Promise<void> {
  for (const key of expiredKeys) {
    await unlink(artifactFile(stateRoot, key)).catch((error: unknown) => {
      if (isMissing(error)) return;
      throw error;
    });
  }
}
