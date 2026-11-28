import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { type FileSnapshotPolicy, fileChangedDuringRead } from './file-snapshot.ts';
import { isMissing } from './fs-presence.ts';

/** A budget or snapshot refusal owned here, distinct from an operating-system errno. */
export class BoundedFileReadError extends Error {}

/**
 * Nonblocking descriptor-bound bytes: non-files and a growing file cannot escape the budget.
 * The owner bootstrap embeds this function by source (`scripts/release-owner-bootstrap.ts`), so
 * it names only `open`, `constants`, `BoundedFileReadError` and `fileChangedDuringRead`.
 */
export async function readBoundedRegularBytes(
  file: string,
  maxBytes = 262_144,
  options: FileSnapshotPolicy & { singleLink?: boolean } = {},
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new BoundedFileReadError('Bounded origin file budget is invalid');
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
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
      const observed = await handle.read(bytes, length, bytes.length - length, length);
      if (observed.bytesRead === 0) break;
      length += observed.bytesRead;
    }
    const after = await handle.stat();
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
    await handle.close();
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
