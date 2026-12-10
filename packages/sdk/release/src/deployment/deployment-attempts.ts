import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../engine/command.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { type MirrorRecord, MirrorRecordSchema } from '../transports/mirror-intent.ts';

/** What a release writes under `state/runtime/attempts`: `<attempt>.json` or `<sha>-<attempt>.json`. */
const ATTEMPT_FILE = /^[A-Za-z0-9._-]+\.json$/;
/**
 * The largest attempt file the node reads. One deployment's history once held attempts of 1.59 MB
 * together; a single attempt past half a stage's output bound is an archive gone wrong, and is
 * named instead of read.
 */
export const ATTEMPT_FILE_MAX_BYTES = STAGE_OUTPUT_MAX_BYTES / 2;

/** An attempt file the reconciliation read past, and why: it is reported, never mirrored. */
export const SkippedAttemptSchema = z.strictObject({
  file: z.string().min(1),
  reason: z.enum(['too-large', 'unreadable']),
});
export type SkippedAttempt = z.infer<typeof SkippedAttemptSchema>;

/**
 * `deployment-attempts-read/v1`: the terminal attempts of a deployment's history, as the records a
 * release mirrors, answered by its node (`apps deployment-attempts`). Only the record is carried,
 * so the answer stays small however long the history is.
 */
export const DeploymentAttemptsReadSchema = z.strictObject({
  schema: z.literal('deployment-attempts-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  records: z.array(MirrorRecordSchema),
  skipped: z.array(SkippedAttemptSchema),
});

/** The record a release mirrors of one attempt: only a finished deploy or rollback has one. */
export function attemptRecord(value: unknown): MirrorRecord | null {
  const parsed = ReleaseAttemptSchema.safeParse(value);
  if (!parsed.success || !parsed.data.finishedAt) return null;
  if (parsed.data.command !== 'auto' && parsed.data.command !== 'rollback') return null;
  if (parsed.data.status !== 'verified' && parsed.data.status !== 'failed') return null;
  return MirrorRecordSchema.parse({
    schemaVersion: 1,
    id: parsed.data.attemptId,
    invocationId: parsed.data.invocationId ?? null,
    sha: parsed.data.sha,
    command: parsed.data.command === 'rollback' ? 'rollback' : 'deploy',
    status: parsed.data.status === 'verified' ? 'succeeded' : 'failed',
    stage: parsed.data.stage,
    startedAt: parsed.data.startedAt,
    finishedAt: parsed.data.finishedAt,
    detail:
      parsed.data.status === 'verified'
        ? `${parsed.data.command} verified`
        : `${parsed.data.stage}: ${parsed.data.failureKind ?? 'release failed'}`,
  });
}

/**
 * Read a deployment's attempt history under its root, each file whole: an attempt that is not
 * finished, or not one the mirror shows, yields no record; a file that is not an attempt, or is
 * larger than `ATTEMPT_FILE_MAX_BYTES`, is named in `skipped` and the rest is read.
 */
export async function readDeploymentAttemptRecords(
  deploymentRoot: string,
): Promise<{ records: MirrorRecord[]; skipped: SkippedAttempt[] }> {
  const root = path.join(deploymentRoot, 'state', 'runtime', 'attempts');
  let names: string[];
  try {
    names = (await readdir(root)).filter((name) => ATTEMPT_FILE.test(name)).sort();
  } catch (error) {
    if (isMissing(error)) return { records: [], skipped: [] };
    throw error;
  }
  const records: MirrorRecord[] = [];
  const skipped: SkippedAttempt[] = [];
  for (const file of names) {
    const entry = path.join(root, file);
    // tolerates: a file removed between the listing and its read; it is no longer history.
    const facts = await stat(entry).catch(() => null);
    if (!facts?.isFile()) continue;
    if (facts.size > ATTEMPT_FILE_MAX_BYTES) {
      skipped.push({ file, reason: 'too-large' });
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(await readFile(entry, 'utf8'));
    } catch {
      // tolerates: a torn or foreign file in the history; it is named, and the rest is mirrored.
      skipped.push({ file, reason: 'unreadable' });
      continue;
    }
    const record = attemptRecord(value);
    if (record) records.push(record);
  }
  return { records, skipped };
}
