import path from 'node:path';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

export function canonicalRepositoryPath(value: string): string {
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  if (
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`Managed consumer path escapes repository: ${value}`);
  }
  return normalized;
}

/**
 * The capture budget of a repository object read: a committed file the plan reads whole is
 * data, and its byte count is data too. `STAGE_OUTPUT_MAX_BYTES` bounds a stage command's
 * diagnostics, and a consumer's lockfile that outgrows it is not a stage failure. The reader
 * therefore states the object's own size — floored at the diagnostic budget, so a small read
 * keeps exactly the room it had — and capped at the content budget, because the text of an object
 * is held in memory and a tracked archive of any size must not be.
 */
export function objectReadBudget(objectBytes: number): number {
  return Math.min(
    Math.max(objectBytes, STAGE_OUTPUT_MAX_BYTES),
    REPOSITORY_CONTENT_MAX_BYTES,
  );
}

interface RepositoryFile {
  projectRoot: string;
  sha: string;
  pathname: string;
}

/** The text of a regular file at a commit, or `null` if the path is absent. */
export async function readGitText(
  input: RepositoryFile & { maxBytes?: number },
): Promise<string | null> {
  const entry = await readGitFileEntry(input);
  if (entry === null) return null;
  const { objectId, objectBytes } = entry;
  if (input.maxBytes !== undefined && objectBytes > input.maxBytes)
    throw new Error(
      `repository-object-too-large: ${input.pathname} at ${input.sha} exceeds ${input.maxBytes} bytes`,
    );
  const result = await runStageCommand({
    command: 'git',
    args: ['--no-replace-objects', 'cat-file', 'blob', objectId],
    cwd: input.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: objectReadBudget(objectBytes) }, exit: 'judge' },
  });
  if (result.exitCode === 0) return result.stdout;
  throw new Error(result.stderr || `Unable to read ${input.pathname} at ${input.sha}`);
}

/** One NUL-framed tree entry with the exact object ID and size. */
export function parseGitFileEntry(input: {
  stdout: string;
  pathname: string;
  sha: string;
}): { objectId: string; objectBytes: number } | null {
  if (input.stdout === '') return null;
  const entry =
    /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40}) +([0-9]+|-|BAD)\t([^\0]+)\0$/.exec(
      input.stdout,
    );
  const objectId = entry?.[3];
  if (!objectId || entry?.[5] !== input.pathname)
    throw new Error(
      `repository-object-metadata-invalid: ${input.pathname} at ${input.sha}`,
    );
  if (entry[2] !== 'blob' || !['100644', '100755'].includes(entry[1] ?? ''))
    throw new Error(
      `repository-path-not-regular-file: ${input.pathname} at ${input.sha}`,
    );
  if (entry[4] === 'BAD')
    throw new Error(`repository-object-probe-failed: ${input.pathname} at ${input.sha}`);
  const objectBytes = Number(entry[4]);
  if (!Number.isSafeInteger(objectBytes) || objectBytes < 0)
    throw new Error(`repository-object-size-invalid: ${input.pathname} at ${input.sha}`);
  return { objectId, objectBytes };
}

/** The regular file's object ID and byte count, or null for an absent path. */
export async function readGitFileEntry(input: RepositoryFile) {
  const pathname = canonicalRepositoryPath(input.pathname);
  if (!GitShaSchema.safeParse(input.sha).success)
    throw new Error(`repository-source-sha-invalid: ${pathname} at ${input.sha}`);
  const result = await runStageCommand({
    command: 'git',
    args: [
      '--no-replace-objects',
      'ls-tree',
      '--full-tree',
      '-l',
      '-z',
      `${input.sha}^{commit}`,
      '--',
      `:(literal)${pathname}`,
    ],
    cwd: input.projectRoot,
    timeoutMs: 8_000,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16_384 }, exit: 'judge' },
  }).catch((cause: unknown) => {
    throw new Error(`repository-object-probe-failed: ${pathname} at ${input.sha}`, {
      cause,
    });
  });
  if (result.exitCode !== 0)
    throw new Error(
      `repository-object-probe-failed: ${pathname} at ${input.sha}: ${result.stderr}`,
    );
  return parseGitFileEntry({ ...input, pathname, stdout: result.stdout });
}
