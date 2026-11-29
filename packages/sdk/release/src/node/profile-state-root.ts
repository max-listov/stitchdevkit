import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';

type ProfileStateRootErrorCode =
  | 'run-envelope-unreadable'
  | 'run-queue-policy-unreadable';

/**
 * Minimal forward-compatible view of `host-apps-profile/v1` for run-policy and queue readers.
 *
 * Deliberately non-strict (`z.object`, not `z.strictObject`) so adding unrelated keys or new
 * discriminated-union variants (such as new `surfaceUpdateSource.kind` values) never blinds
 * run-queue or run-progress observers on shared hosts. Only `schema`, `stateRoot` and the
 * retired `runEnvelope` key are judged here.
 */
const MinimalNodeProfileStateRootSchema = z.object({
  schema: z.literal('host-apps-profile/v1'),
  stateRoot: absolutePath('host apps state root must be absolute'),
});

/** Format a filesystem or runtime IO failure cleanly for policy refusal messages. */
export function formatPolicyIoDetail(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : null;
    return code ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

/**
 * Read only `stateRoot` from a `host-apps-profile/v1` file.
 *
 * Returns `null` only on `ENOENT`. IO failures, malformed JSON, invalid `schema`, retired
 * `runEnvelope` or missing/non-absolute `stateRoot` fail closed with the file path and exact
 * field reason, while unknown keys and unrelated sections are ignored.
 */
export async function readNodeProfileStateRoot(
  profileFile: string,
  errorCode: ProfileStateRootErrorCode,
): Promise<string | null> {
  const raw = await readFile(profileFile, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new RunWorkloadError(
      errorCode,
      `node profile ${profileFile} IO failed (${formatPolicyIoDetail(error)})`,
      { cause: error },
    );
  });
  if (raw === null) return null;
  const parsedJson = parseJsonOrNull(raw);
  if (parsedJson === null) {
    throw new RunWorkloadError(
      errorCode,
      `node profile ${profileFile} is not valid JSON`,
    );
  }
  if (
    typeof parsedJson === 'object' &&
    !Array.isArray(parsedJson) &&
    'runEnvelope' in parsedJson &&
    parsedJson.runEnvelope !== undefined
  ) {
    throw new RunWorkloadError(
      errorCode,
      `node profile ${profileFile} declares retired field runEnvelope; move run policy to run-envelope.json`,
    );
  }
  const parsed = MinimalNodeProfileStateRootSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new RunWorkloadError(
      errorCode,
      `node profile ${profileFile} is invalid: ${issues}`,
    );
  }
  return parsed.data.stateRoot;
}
