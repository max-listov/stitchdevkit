import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { type FileSnapshotPolicy, fileChangedDuringRead } from './file-snapshot.ts';
import { isMissing } from './fs-presence.ts';

/** A budget or snapshot refusal owned here, distinct from an operating-system errno. */
export class BoundedFileReadError extends Error {}

/**
 * Nonblocking descriptor-bound bytes: non-files and a growing file cannot escape the budget.
 * Read on the calling thread: the resident reader reads small declared files on every request,
 * and each asynchronous open, stat, read and close was a round trip through Bun's worker pool
 * (`lstatOrNullSync`).
 */
export async function readBoundedRegularBytes(
  file: string,
  maxBytes = 262_144,
  options: FileSnapshotPolicy & { singleLink?: boolean } = {},
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new BoundedFileReadError('Bounded origin file budget is invalid');
  const descriptor = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile() ||
      (options.singleLink && metadata.nlink !== 1) ||
      metadata.size < 1 ||
      metadata.size > maxBytes
    )
      throw new BoundedFileReadError(`Bounded origin file is invalid: ${file}`);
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
    if (
      length !== metadata.size ||
      (options.singleLink && after.nlink !== 1) ||
      fileChangedDuringRead(metadata, after, options)
    )
      throw new BoundedFileReadError(
        `Bounded origin file changed while reading: ${file}`,
      );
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
