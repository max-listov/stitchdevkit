import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../../../src/bounded-file.ts';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { attemptLogFileName } from '../../release/log-artifact-contract.ts';

const MAX_ATTEMPT_BYTES = 4 * 1024 * 1024;

/** What is read of an attempt to tell whose it is, whatever version wrote it. */
const AttemptSchema = z.object({
  attemptId: z.uuid(),
  invocationId: z.string().nullable().optional(),
  command: z.string(),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema.nullable(),
});

/** A stretch of the log of a release: a file, and where in the whole log it begins and ends. */
export interface EarlierAttemptLog {
  readonly file: string;
  readonly start: number;
  readonly end: number;
}

/**
 * The logs that come before the one of the attempt a release ended with: of its earlier attempts, and of the build
 * made ahead for it (`prewarm`), which is an attempt of the same commit without an invocation. A build made ahead of
 * an earlier release of the commit belongs to that one.
 */
export async function earlierAttemptLogs(
  attemptsRoot: string,
  release: { sha: string; attemptId: string; invocationId: string; startedAt: string },
): Promise<EarlierAttemptLog[]> {
  const began = Date.parse(release.startedAt);
  const names = (await readdir(attemptsRoot)).filter(
    (name) => name.startsWith(`${release.sha}-`) && name.endsWith('.json'),
  );
  const read = await Promise.all(
    names.map(async (name) => {
      // tolerates: an attempt that cannot be read; the log is told without it.
      const text = await readBoundedRegularFileOrNull(
        path.join(attemptsRoot, name),
        MAX_ATTEMPT_BYTES,
      ).catch(() => null);
      return AttemptSchema.safeParse(text === null ? null : parseJsonOrNull(text)).data;
    }),
  );
  const before = read.flatMap((attempt) =>
    attempt &&
    attempt.attemptId !== release.attemptId &&
    attempt.finishedAt !== null &&
    Date.parse(attempt.finishedAt) <= began
      ? [attempt]
      : [],
  );
  const othersBegan = Math.max(
    0,
    ...before
      .filter(({ invocationId }) => invocationId && invocationId !== release.invocationId)
      .map(({ startedAt }) => Date.parse(startedAt)),
  );
  const own = before
    .filter(
      ({ command, invocationId, startedAt }) =>
        invocationId === release.invocationId ||
        (!invocationId && command === 'prewarm' && Date.parse(startedAt) > othersBegan),
    )
    .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
  const logs: EarlierAttemptLog[] = [];
  let start = 0;
  for (const { attemptId } of own) {
    const file = path.join(attemptsRoot, attemptLogFileName(release.sha, attemptId));
    const metadata = await orNullWhenAbsent(() => lstat(file));
    if (!metadata?.isFile() || metadata.size === 0) continue;
    logs.push({ file, start, end: start + metadata.size });
    start += metadata.size;
  }
  return logs;
}

/** At most `bytes` of an earlier log from `offset` of the whole one. */
export async function readEarlierLog(
  log: EarlierAttemptLog,
  offset: number,
  bytes: number,
): Promise<Buffer> {
  const handle = await open(log.file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(Math.min(bytes, log.end - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset - log.start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
