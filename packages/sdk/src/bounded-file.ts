import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { withAnchoredFilePath } from './anchored-path.ts';
import { type FileSnapshotPolicy, fileChangedDuringRead } from './file-snapshot.ts';
import { isMissing } from './fs-presence.ts';

type BoundedFileReadReason =
  | 'invalid-budget'
  | 'not-regular-file'
  | 'hard-linked'
  | 'empty'
  | 'too-large'
  | 'changed-during-read';

/**
 * One known peer hard link that `singleLink` may account for when `nlink === 2`:
 * an anchored path `{ root, relativePath }` that must resolve with no symlinks to a
 * distinct directory entry sharing the exact same `(dev, ino)` as the opened file.
 */
export interface AllowedHardLinkCompanion {
  /** Physical root directory that anchors `relativePath` without following symlinks. */
  root: string;
  /** Relative path beneath `root` that may hold the one allowed companion hard link. */
  relativePath: string;
  /**
   * Physical path of the primary file being read, proving the companion is a distinct
   * directory entry rather than the same path checked twice.
   */
  primaryPath: string;
}

/** A budget or snapshot refusal owned here, distinct from an operating-system errno. */
export class BoundedFileReadError extends Error {
  readonly reason: BoundedFileReadReason | undefined;

  constructor(message: string, reason?: BoundedFileReadReason) {
    super(message);
    this.reason = reason;
  }
}

async function matchesAnchoredHardLinkCompanion(
  metadata: { readonly dev: number; readonly ino: number; readonly nlink: number },
  companion: AllowedHardLinkCompanion,
): Promise<boolean> {
  if (metadata.nlink !== 2) return false;
  const primaryResolved = path.resolve(companion.primaryPath);
  const companionResolved = path.resolve(companion.root, companion.relativePath);
  if (primaryResolved === companionResolved) return false;
  try {
    return await withAnchoredFilePath(
      companion.root,
      companion.relativePath,
      async (companionFile) => {
        const companionFd = openSync(
          companionFile,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const companionStat = fstatSync(companionFd);
          return (
            companionStat.isFile() &&
            companionStat.nlink === 2 &&
            companionStat.dev === metadata.dev &&
            companionStat.ino === metadata.ino
          );
        } finally {
          closeSync(companionFd);
        }
      },
    );
  } catch {
    // tolerates: missing, symlinked, or unreadable companion does not account for the second link.
    return false;
  }
}

/**
 * Nonblocking descriptor-bound bytes: non-files and a growing file cannot escape the budget.
 * Read on the calling thread: the resident reader reads small declared files on every request,
 * and each asynchronous open, stat, read and close was a round trip through Bun's worker pool
 * (`lstatOrNullSync`).
 */
export async function readBoundedRegularBytes(
  file: string,
  maxBytes = 262_144,
  options: FileSnapshotPolicy & {
    singleLink?: boolean;
    allowedHardLinkCompanion?: AllowedHardLinkCompanion;
  } = {},
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new BoundedFileReadError(
      'Bounded origin file budget is invalid',
      'invalid-budget',
    );
  const descriptor = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile())
      throw new BoundedFileReadError(
        `Bounded origin file is invalid: ${file} is not a regular file`,
        'not-regular-file',
      );
    let verifiedCompanion = false;
    if (options.singleLink && metadata.nlink !== 1) {
      verifiedCompanion =
        options.allowedHardLinkCompanion !== undefined &&
        (await matchesAnchoredHardLinkCompanion(
          metadata,
          options.allowedHardLinkCompanion,
        ));
      if (!verifiedCompanion)
        throw new BoundedFileReadError(
          `Bounded origin file is invalid: ${file} has ${metadata.nlink} hard links`,
          'hard-linked',
        );
    }
    if (metadata.size < 1)
      throw new BoundedFileReadError(
        `Bounded origin file is invalid: ${file} is empty`,
        'empty',
      );
    if (metadata.size > maxBytes)
      throw new BoundedFileReadError(
        `Bounded origin file is invalid: ${file} is ${metadata.size} bytes, over the limit of ${maxBytes}`,
        'too-large',
      );
    const bytes = Buffer.alloc(metadata.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const bytesRead = readSync(
        descriptor,
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = fstatSync(descriptor);
    if (length !== metadata.size || fileChangedDuringRead(metadata, after, options))
      throw new BoundedFileReadError(
        `Bounded origin file changed while reading: ${file}`,
        'changed-during-read',
      );
    if (options.singleLink && after.nlink !== 1) {
      const companionStillMatches =
        verifiedCompanion &&
        options.allowedHardLinkCompanion !== undefined &&
        (await matchesAnchoredHardLinkCompanion(after, options.allowedHardLinkCompanion));
      if (!companionStillMatches)
        throw new BoundedFileReadError(
          `Bounded origin file changed while reading: ${file}`,
          'hard-linked',
        );
    }
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

export async function readBoundedRegularFile(
  file: string,
  maxBytes = 262_144,
  options: FileSnapshotPolicy = {},
): Promise<string> {
  return (await readBoundedRegularBytes(file, maxBytes, options)).toString('utf8');
}

export async function readBoundedRegularFileOrNull(
  file: string,
  maxBytes = 1_048_576,
): Promise<string | null> {
  try {
    return await readBoundedRegularFile(file, maxBytes);
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}
