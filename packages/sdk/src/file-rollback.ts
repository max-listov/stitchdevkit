import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isMissing, lstatOrNull } from './fs-presence.ts';

const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;

interface FileSnapshot {
  readonly file: string;
  readonly bytes: Buffer | null;
  readonly mode: number | undefined;
}

async function readRegularFileNoFollow(
  file: string,
): Promise<{ bytes: Buffer; mode: number } | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(
      `file-rollback-unsafe-path: ${file} cannot be opened safely (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) {
      throw new Error(`file-rollback-unsafe-path: ${file} is not a bounded regular file`);
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(bytes, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { bytes: bytes.subarray(0, offset), mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/**
 * Run `operation` after recording the exact bytes and mode (or absence) of every regular file in
 * `files` via `O_NOFOLLOW` (refusing symlinks and supporting 0-byte files). If `operation` throws,
 * restore each path that changed back to its pre-operation bytes before rethrowing.
 */
export async function restoreFilesOnFailure<T>(
  files: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const unique = [...new Set(files.map((file) => path.resolve(file)))];
  const snapshots: FileSnapshot[] = [];
  for (const file of unique) {
    const read = await readRegularFileNoFollow(file);
    snapshots.push({
      file,
      bytes: read?.bytes ?? null,
      mode: read?.mode,
    });
  }
  try {
    return await operation();
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const entry of snapshots) {
      try {
        const currentStat = await lstatOrNull(entry.file);
        if (entry.bytes === null) {
          if (currentStat !== null) await rm(entry.file, { force: true });
          continue;
        }
        const current =
          currentStat !== null && !currentStat.isSymbolicLink() && currentStat.isFile()
            ? await readRegularFileNoFollow(entry.file)
            : null;
        if (current === null || !current.bytes.equals(entry.bytes)) {
          await writeFileAtomic(
            entry.file,
            entry.bytes,
            entry.mode === undefined ? {} : { mode: entry.mode },
          );
        }
      } catch (rollbackError) {
        // tolerates: finish restoring the remaining files, then report every rollback failure alongside the original error.
        rollbackErrors.push(
          `${entry.file}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    if (rollbackErrors.length > 0) {
      const causeMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`${causeMessage}; rollback failed: ${rollbackErrors.join('; ')}`, {
        cause: error,
      });
    }
    throw error;
  }
}
