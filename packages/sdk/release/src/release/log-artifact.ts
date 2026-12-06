import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { ObservationEventInputSchema } from '../node/observation/observation-event-input.ts';
import { readObservationJournalRecord } from '../node/observation/observation-journal.ts';
import { ReleaseLifecycleEventSchema } from './lifecycle-events-contract.ts';
import {
  attemptLogFileName,
  MAX_RELEASE_LOG_ARTIFACT_BYTES,
  type ReleaseLogArtifactReader,
  type ReleaseLogArtifactReadInput,
  ReleaseLogArtifactReadInputSchema,
  type ReleaseLogArtifactReadResult,
  ReleaseLogArtifactReadResultSchema,
  type ReleaseLogArtifactReference,
  StageLogEntrySchema,
} from './log-artifact-contract.ts';

const lineCursorPattern = /^v1-([0-9]{20})$/;

function lineCursor(index: number): string {
  return `v1-${String(index).padStart(20, '0')}`;
}

function lineIndex(cursor: string | null): number {
  if (!cursor) return 0;
  const match = lineCursorPattern.exec(cursor);
  const rawIndex = match?.[1];
  if (!rawIndex) throw new Error(`Invalid release log line cursor: ${cursor}`);
  const index = Number(rawIndex);
  if (!Number.isSafeInteger(index)) {
    throw new Error(`Unsafe release log line cursor: ${cursor}`);
  }
  return index;
}

async function readExactRange(
  target: string,
  reference: ReleaseLogArtifactReference,
): Promise<
  | { status: 'ok'; bytes: string }
  | { status: 'expired-retention' }
  | { status: 'corrupt-artifact' }
> {
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: unknown) => {
      if (isMissing(error)) {
        return null;
      }
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ELOOP' || error.code === 'ENOTDIR')
      ) {
        return false;
      }
      throw error;
    },
  );
  if (handle === null) return { status: 'expired-retention' };
  if (handle === false) return { status: 'corrupt-artifact' };
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.size < reference.byteOffset + reference.byteLength
    ) {
      return { status: 'corrupt-artifact' };
    }
    const buffer = Buffer.alloc(reference.byteLength);
    let readBytes = 0;
    while (readBytes < reference.byteLength) {
      const result = await handle.read(
        buffer,
        readBytes,
        reference.byteLength - readBytes,
        reference.byteOffset + readBytes,
      );
      if (result.bytesRead === 0) return { status: 'corrupt-artifact' };
      readBytes += result.bytesRead;
    }
    return { status: 'ok', bytes: buffer.toString('utf8') };
  } finally {
    await handle.close();
  }
}

function parseEntries(
  bytes: string,
  reference: ReleaseLogArtifactReference,
): z.infer<typeof StageLogEntrySchema>[] | null {
  if (!bytes.endsWith('\n')) return null;
  const lines = bytes.slice(0, -1).split('\n');
  if (lines.length !== reference.lineCount) return null;
  try {
    const entries = lines.map((line) => StageLogEntrySchema.parse(JSON.parse(line)));
    if (entries.some((entry) => entry.stage !== reference.stage)) return null;
    return entries;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return null;
    throw error;
  }
}

function sliceEntries(
  entries: z.infer<typeof StageLogEntrySchema>[],
  reference: ReleaseLogArtifactReference,
  input: z.output<typeof ReleaseLogArtifactReadInputSchema>,
): ReleaseLogArtifactReadResult {
  const start = lineIndex(input.afterLine);
  if (start > entries.length) {
    return { status: 'invalid-cursor', lineCount: entries.length };
  }
  const selected = [];
  let returnedBytes = 0;
  for (const entry of entries.slice(start)) {
    if (selected.length >= input.maxLines) break;
    const entryBytes = Buffer.byteLength(`${JSON.stringify(entry)}\n`);
    if (returnedBytes + entryBytes > input.maxBytes) {
      if (selected.length === 0) {
        return {
          status: 'slice-too-small',
          maxBytes: input.maxBytes,
          minimumBytes: entryBytes,
        };
      }
      break;
    }
    selected.push(entry);
    returnedBytes += entryBytes;
  }
  const consumed = start + selected.length;
  return ReleaseLogArtifactReadResultSchema.parse({
    status: 'ok',
    schemaVersion: 1,
    artifactType: 'release-log',
    artifactId: reference.artifactId,
    sha256: reference.sha256,
    invocationId: reference.invocationId,
    attemptId: reference.attemptId,
    sha: reference.sha,
    stage: reference.stage,
    transitionOrdinal: reference.transitionOrdinal,
    lifecycleCursor: input.cursor,
    byteOffset: reference.byteOffset,
    byteLength: reference.byteLength,
    lineCount: reference.lineCount,
    sourceBytes: reference.sourceBytes,
    truncated: reference.truncated,
    capturedAt: reference.capturedAt,
    retentionDays: reference.retentionDays,
    entries: selected,
    returnedBytes,
    nextCursor: consumed < entries.length ? lineCursor(consumed) : null,
  });
}

async function readReleaseLogArtifact(
  runtimeRoot: string,
  rawInput: ReleaseLogArtifactReadInput,
): Promise<ReleaseLogArtifactReadResult> {
  const input = ReleaseLogArtifactReadInputSchema.parse(rawInput);
  const journal = await readObservationJournalRecord({
    runtimeRoot,
    cursor: input.cursor,
  });
  if (journal.status === 'expired-retention') {
    return { status: 'expired-retention' };
  }
  if (journal.status === 'not-found') return { status: 'unknown-reference' };
  if (journal.status === 'corrupt-record') return { status: 'corrupt-event' };
  const event = ReleaseLifecycleEventSchema.safeParse(
    ObservationEventInputSchema.parse(journal.record),
  );
  if (!event.success) return { status: 'corrupt-event' };
  const evidence = [
    event.data.payload.logArtifact,
    event.data.payload.cleanupLogArtifact,
  ].find(
    (candidate) =>
      candidate?.status === 'available' &&
      candidate.reference.sha256 === input.sha256 &&
      candidate.reference.attemptId === input.attemptId,
  );
  if (
    evidence?.status !== 'available' ||
    evidence.reference.sha256 !== input.sha256 ||
    evidence.reference.attemptId !== input.attemptId
  ) {
    return { status: 'unknown-reference' };
  }
  if (
    evidence.reference.invocationId !== event.data.invocationId ||
    evidence.reference.attemptId !== event.data.attemptId ||
    evidence.reference.sha !== event.data.sha ||
    (evidence === event.data.payload.logArtifact
      ? evidence.reference.stage !== event.data.payload.productionStage ||
        evidence.reference.transitionOrdinal !== event.data.payload.transitionOrdinal
      : evidence.reference.stage !== 'cleanup')
  ) {
    return { status: 'identity-mismatch' };
  }
  const reference = evidence.reference;
  if (reference.byteLength > MAX_RELEASE_LOG_ARTIFACT_BYTES) {
    return {
      status: 'oversized',
      maxBytes: MAX_RELEASE_LOG_ARTIFACT_BYTES,
      observedBytes: reference.byteLength,
    };
  }
  const target = path.join(
    runtimeRoot,
    'state/runtime/attempts',
    attemptLogFileName(reference.sha, reference.attemptId),
  );
  const artifact = await readExactRange(target, reference);
  if (artifact.status !== 'ok') return artifact;
  const actualSha256 = sha256Hex(artifact.bytes);
  if (actualSha256 !== reference.sha256) {
    return {
      status: 'digest-mismatch',
      expectedSha256: reference.sha256,
      actualSha256,
    };
  }
  const entries = parseEntries(artifact.bytes, reference);
  if (!entries) return { status: 'identity-mismatch' };
  return sliceEntries(entries, reference, input);
}

/** Bind the owner runtime root once; requests contain no path or command. */
export function createReleaseLogArtifactReader(input: {
  runtimeRoot: string;
}): ReleaseLogArtifactReader {
  const runtimeRoot = path.resolve(z.string().min(1).parse(input.runtimeRoot));
  return (request) => readReleaseLogArtifact(runtimeRoot, request);
}
