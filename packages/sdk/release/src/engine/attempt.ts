import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { withEvidenceRecordWrite } from '../node/release/evidence-write-lock.ts';
import { attemptLogFileName } from '../release/log-artifact-contract.ts';
import { failureDescriptions } from '../terminal/failure-text.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from './outcome-schema.ts';

export const ReleaseInvocationPointerSchema = z
  .object({
    schemaVersion: z.literal(1),
    invocationId: ReleaseInvocationIdSchema,
    attemptId: z.uuid(),
    sha: GitShaSchema,
    attemptFile: z.string().min(1),
    logFile: z.string().min(1),
    startedAt: UtcInstantSchema,
    updatedAt: UtcInstantSchema,
  })
  .superRefine((pointer, context) => {
    const stem = `${pointer.sha}-${pointer.attemptId}`;
    if (pointer.attemptFile !== `${stem}.json`) {
      context.addIssue({
        code: 'custom',
        path: ['attemptFile'],
        message: 'attemptFile must name the exact correlated attempt archive',
      });
    }
    if (pointer.logFile !== attemptLogFileName(pointer.sha, pointer.attemptId)) {
      context.addIssue({
        code: 'custom',
        path: ['logFile'],
        message: 'logFile must name the exact correlated attempt log',
      });
    }
  });

export function parseCorrelatedReleaseInvocationPointer(
  raw: unknown,
  expected: { invocationId: string; sha: string },
) {
  const pointer = ReleaseInvocationPointerSchema.parse(raw);
  if (pointer.invocationId !== expected.invocationId || pointer.sha !== expected.sha)
    throw new Error('launcher-pointer-correlation-mismatch');
  return pointer;
}

async function writeAtomicJson(target: string, value: unknown): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
}

export async function writeReleaseAttempt(
  targets: { latest: string; archive: string },
  attempt: ReleaseAttempt,
): Promise<void> {
  const validated = ReleaseAttemptSchema.parse(attempt);
  return withEvidenceRecordWrite(targets.archive, async () => {
    for (const target of [targets.archive, targets.latest]) {
      await writeAtomicJson(target, validated);
    }
  });
}

/**
 * An attempt that never became the latest one: a run refused before the engine
 * admitted it may overlap a run that did, and the latest report is that run's.
 */
export async function writeArchivedReleaseAttempt(
  archive: string,
  attempt: ReleaseAttempt,
): Promise<void> {
  const validated = ReleaseAttemptSchema.parse(attempt);
  await withEvidenceRecordWrite(archive, () => writeAtomicJson(archive, validated));
}

/**
 * Publish an O(1) observational projection after the authoritative attempt.
 * Callers deliberately handle I/O failure fail-open: absence of this index
 * may degrade the witness, but must never change a production release result.
 */
export async function writeReleaseInvocationPointer(
  target: string,
  attempt: ReleaseAttempt,
): Promise<void> {
  const validated = ReleaseAttemptSchema.parse(attempt);
  if (!validated.invocationId) {
    throw new Error('Invocation pointer requires an attempt invocationId');
  }
  const stem = `${validated.sha}-${validated.attemptId}`;
  const pointer = ReleaseInvocationPointerSchema.parse({
    schemaVersion: 1,
    invocationId: validated.invocationId,
    attemptId: validated.attemptId,
    sha: validated.sha,
    attemptFile: `${stem}.json`,
    logFile: attemptLogFileName(validated.sha, validated.attemptId),
    startedAt: validated.startedAt,
    updatedAt: new Date().toISOString(),
  });
  await writeAtomicJson(target, pointer);
}

export function failureKind(error: unknown): string {
  try {
    if (error instanceof AggregateError) return 'AggregateError';
    if (error instanceof Error && error.name) return error.name;
  } catch {
    // tolerates: an unreadable error name is reported as UnknownFailure below; it cannot prevent a failed record.
  }
  return 'UnknownFailure';
}

/** How far a cause chain is followed before the sentence stops being read. */
const FAILURE_CAUSE_DEPTH = 4;
const FAILURE_DETAIL_BYTES = 2_000;

/**
 * The whole sentence, not the outermost word of it.
 *
 * A stage wrapper carries the precise refusal as its `cause` and reports its
 * own message, so an activation that refused a healthy process because its
 * binding did not match said `systemd activation failed` and nothing else —
 * not in the console, not in the attempt record, not in the log. Every
 * `systemctl` in that attempt had exited 0, `processActivation` was null and
 * `failureKind` was `AggregateError`, so the one fact that ends the
 * investigation existed at the moment of the throw and reached no reader.
 *
 * The chain is followed rather than the top taken, because the refusal is
 * usually two or three wrappers down; an `AggregateError` contributes its
 * members, because that is where a parallel activation puts them. Bounded in
 * depth and in bytes: this is written into a durable record, and a cause chain
 * with a cycle or a megabyte of text in it must not be the reason a release
 * cannot record why it failed.
 */
export function describeAttemptFailure(
  error: unknown,
  depth = FAILURE_CAUSE_DEPTH,
): string {
  const unique: string[] = [];
  for (const description of failureDescriptions(error, depth, { omitEmpty: true })) {
    const sentence = description.trim();
    if (
      unique.some(
        (previous) =>
          previous === sentence ||
          previous.endsWith(`: ${sentence}`) ||
          previous.endsWith(` <- ${sentence}`),
      )
    )
      continue;
    unique.push(sentence);
    if (Buffer.byteLength(unique.join(': ')) > FAILURE_DETAIL_BYTES) break;
  }
  if (unique.length === 0) return failureKind(error);
  const joined = unique.join(': ');
  const bytes = Buffer.from(joined);
  return bytes.length <= FAILURE_DETAIL_BYTES
    ? joined
    : `${bytes.subarray(0, FAILURE_DETAIL_BYTES).toString()}…`;
}
