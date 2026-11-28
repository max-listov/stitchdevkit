import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { type FileSnapshotPolicy, fileChangedDuringRead } from './file-snapshot.ts';
import { orNullWhenAbsent } from './fs-presence.ts';

type FileDigestOptions = FileSnapshotPolicy & {
  signal?: AbortSignal;
  expectedBytes?: number;
  /** Follow atomic replacements until the path names the file whose bytes were read. */
  currentPath?: boolean;
};

/** The digest of a regular file, or `null` when nothing is there; an unreadable file raises. */
export function fileSha256OrNull(
  filePath: string,
  options: FileDigestOptions = {},
): Promise<string | null> {
  return orNullWhenAbsent(() => fileSha256(filePath, options));
}

export class FileDigestSizeMismatch extends Error {
  constructor(
    readonly observedBytes: number,
    expectedBytes: number,
  ) {
    super(`Expected ${expectedBytes} bytes to hash, found ${observedBytes}`);
    this.name = 'FileDigestSizeMismatch';
  }
}

export async function fileSha256(
  filePath: string,
  options: FileDigestOptions = {},
): Promise<string> {
  // A path in continuous replacement must not spend an unbounded number of full file reads.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const digest = await readFileDigest(filePath, options);
    if (digest !== null) return digest;
  }
  throw new Error(`File kept being replaced while hashing: ${filePath}`);
}

/** The pathname still refers to the held descriptor. Its inode cannot be recycled while open. */
async function namedSnapshot(
  filePath: string,
  handle: FileHandle,
  opened: Stats,
): Promise<Stats | null> {
  const named = await lstat(filePath);
  if (opened.dev !== named.dev || opened.ino !== named.ino) return null;
  // Some filesystems use inode numbers beyond JavaScript's exact integer range.
  if (!Number.isSafeInteger(opened.dev) || !Number.isSafeInteger(opened.ino)) {
    const [heldId, namedId] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(filePath, { bigint: true }),
    ]);
    if (heldId.dev !== namedId.dev || heldId.ino !== namedId.ino) return null;
  }
  return named;
}

async function readFileDigest(
  filePath: string,
  options: FileDigestOptions,
): Promise<string | null> {
  options.signal?.throwIfAborted();
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile())
      throw new Error(`File digest requires a regular file: ${filePath}`);
    if (options.expectedBytes !== undefined && metadata.size !== options.expectedBytes) {
      if (options.currentPath && !(await namedSnapshot(filePath, handle, metadata)))
        return null;
      throw new FileDigestSizeMismatch(metadata.size, options.expectedBytes);
    }
    // An abort during open/stat must be observed before reading any file bytes.
    options.signal?.throwIfAborted();
    const hash = createHash('sha256');
    if (metadata.size > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, metadata.size));
      let offset = 0;
      while (offset < metadata.size) {
        options.signal?.throwIfAborted();
        const toRead = Math.min(buffer.length, metadata.size - offset);
        const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
        options.signal?.throwIfAborted();
        if (bytesRead === 0) throw new Error(`File changed while hashing: ${filePath}`);
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
    }
    const after = options.currentPath
      ? await namedSnapshot(filePath, handle, metadata)
      : await handle.stat();
    if (after === null) return null;
    if (fileChangedDuringRead(metadata, after, options))
      throw new Error(`File changed while hashing: ${filePath}`);
    options.signal?.throwIfAborted();
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}
