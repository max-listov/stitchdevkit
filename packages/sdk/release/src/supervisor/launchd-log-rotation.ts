import { constants } from 'node:fs';
import { type FileHandle, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  isMissing,
  lstatOrNull,
  orNullWhenAbsent,
  readdirOrEmpty,
} from '../../../src/fs-presence.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';

/** Rotate a macOS `devkit process` log once it exceeds 16 MiB. */
export const LAUNCHD_PROCESS_LOG_MAX_BYTES = 16 * 1_048_576;

/** Whole-line tail kept in the active log file so readers never observe an empty tail after rotation. */
export const LAUNCHD_PROCESS_LOG_KEPT_BYTES = 262_144;

/** Number of rotated `.log.1`..`.log.N` generations retained beside each active process log file. */
export const LAUNCHD_PROCESS_LOG_MAX_BACKUPS = 3;

const COPY_CHUNK_BYTES = 262_144;
const ARCHIVE_FILE_MODE = 0o600;
const MAX_ALLOWED_BACKUPS = 32;

/** Size and retention bounds for in-place `launchd` log rotation. */
export interface LaunchdLogRotationLimits {
  readonly maxBytes: number;
  readonly keptBytes: number;
  readonly maxBackups: number;
}

const DEFAULT_PROCESS_LOG_LIMITS: LaunchdLogRotationLimits = {
  maxBytes: LAUNCHD_PROCESS_LOG_MAX_BYTES,
  keptBytes: LAUNCHD_PROCESS_LOG_KEPT_BYTES,
  maxBackups: LAUNCHD_PROCESS_LOG_MAX_BACKUPS,
};

/** Outcome reported for one `launchd` log file inspection or rotation attempt. */
export type LaunchdLogRotationOutcome =
  | { readonly status: 'absent'; readonly file: string }
  | { readonly status: 'within'; readonly file: string; readonly bytes: number }
  | {
      readonly status: 'rotated';
      readonly file: string;
      readonly previousBytes: number;
      readonly keptBytes: number;
      readonly archivedBytes: number;
      readonly backups: number;
    }
  | { readonly status: 'busy'; readonly file: string }
  | {
      readonly status: 'skipped';
      readonly file: string;
      readonly reason: 'symlink' | 'not-regular-file' | 'hardlinked';
    }
  | {
      readonly status: 'failed';
      readonly file: string;
      readonly detail: string;
      readonly cause?: unknown;
    };

function assertRotationLimits(limits: LaunchdLogRotationLimits): void {
  if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1) {
    throw new Error(
      `launchd log maxBytes must be a positive integer: ${limits.maxBytes}`,
    );
  }
  if (
    !Number.isSafeInteger(limits.keptBytes) ||
    limits.keptBytes < 0 ||
    limits.keptBytes >= limits.maxBytes
  ) {
    throw new Error(
      `launchd log keptBytes must be an integer in [0, ${limits.maxBytes}): ${limits.keptBytes}`,
    );
  }
  if (
    !Number.isSafeInteger(limits.maxBackups) ||
    limits.maxBackups < 0 ||
    limits.maxBackups > MAX_ALLOWED_BACKUPS
  ) {
    throw new Error(
      `launchd log maxBackups must be an integer in [0, ${MAX_ALLOWED_BACKUPS}]: ${limits.maxBackups}`,
    );
  }
}

async function readExactRange(
  handle: FileHandle,
  length: number,
  offset: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(
      buffer,
      total,
      length - total,
      offset + total,
    );
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === length ? buffer : buffer.subarray(0, total);
}

async function writeAllRange(
  handle: FileHandle,
  buffer: Buffer,
  offset: number,
): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      written,
      buffer.length - written,
      offset + written,
    );
    if (bytesWritten === 0) {
      throw new Error('short write while rotating launchd log file');
    }
    written += bytesWritten;
  }
}

async function findNextNewlineOffset(
  handle: FileHandle,
  startOffset: number,
  endOffset: number,
): Promise<number | null> {
  const chunk = Buffer.alloc(
    Math.min(COPY_CHUNK_BYTES, Math.max(0, endOffset - startOffset)),
  );
  let cursor = startOffset;
  while (cursor < endOffset) {
    const toRead = Math.min(chunk.length, endOffset - cursor);
    const { bytesRead } = await handle.read(chunk, 0, toRead, cursor);
    if (bytesRead === 0) return null;
    const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
    if (newline >= 0) return cursor + newline + 1;
    cursor += bytesRead;
  }
  return null;
}

async function tailCutOffset(
  handle: FileHandle,
  size: number,
  keptBytes: number,
): Promise<number> {
  if (keptBytes === 0) return size;
  const windowLength = Math.min(keptBytes, size);
  const windowStart = size - windowLength;
  const tail = await readExactRange(handle, windowLength, windowStart);
  const newline = tail.indexOf(0x0a);
  return newline < 0 ? size : windowStart + newline + 1;
}

async function shiftLogBackups(file: string, maxBackups: number): Promise<void> {
  for (let index = 1; index <= maxBackups; index += 1) {
    const candidate = `${file}.${index}`;
    const info = await lstatOrNull(candidate);
    if (info !== null && (!info.isFile() || info.nlink !== 1)) {
      throw new Error(`refusing non-regular rotated log: ${candidate}`);
    }
  }
  await orNullWhenAbsent(() => unlink(`${file}.${maxBackups}`));
  for (let index = maxBackups - 1; index >= 1; index -= 1) {
    const source = `${file}.${index}`;
    if ((await lstatOrNull(source)) !== null) {
      await rename(source, `${file}.${index + 1}`);
    }
  }
}

async function archiveLogSegment(
  handle: FileHandle,
  file: string,
  archiveStart: number,
  cutOffset: number,
  maxBackups: number,
): Promise<number> {
  const tempPath = `${file}.rotating`;
  const stale = await lstatOrNull(tempPath);
  if (stale !== null) {
    if (!stale.isFile() || stale.nlink !== 1) {
      throw new Error(`refusing non-regular log staging file: ${tempPath}`);
    }
    await unlink(tempPath);
  }
  const out = await open(
    tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    ARCHIVE_FILE_MODE,
  );
  let outClosed = false;
  let renamed = false;
  try {
    const chunk = Buffer.alloc(
      Math.min(COPY_CHUNK_BYTES, Math.max(1, cutOffset - archiveStart)),
    );
    let cursor = archiveStart;
    let copied = 0;
    while (cursor < cutOffset) {
      const toRead = Math.min(chunk.length, cutOffset - cursor);
      const { bytesRead } = await handle.read(chunk, 0, toRead, cursor);
      if (bytesRead === 0) break;
      await writeAllRange(out, chunk.subarray(0, bytesRead), copied);
      cursor += bytesRead;
      copied += bytesRead;
    }
    await out.close();
    outClosed = true;
    await shiftLogBackups(file, maxBackups);
    await rename(tempPath, `${file}.1`);
    renamed = true;
    return copied;
  } finally {
    if (!outClosed) {
      await out.close();
    }
    if (!renamed) {
      await orNullWhenAbsent(() => unlink(tempPath));
    }
  }
}

async function countLogBackups(file: string, maxBackups: number): Promise<number> {
  let count = 0;
  for (let index = 1; index <= maxBackups; index += 1) {
    const info = await lstatOrNull(`${file}.${index}`);
    if (info?.isFile()) count += 1;
  }
  return count;
}

/**
 * Rotate one `launchd` `StandardOutPath`/`StandardErrorPath` log file in place while preserving
 * its inode so active `O_APPEND` descriptors keep writing to the same file.
 *
 * When the file exceeds `limits.maxBytes`, bytes preceding the retained whole-line tail (capped at
 * `limits.maxBytes` and aligned to a newline when trimming an oversized pre-existing log) are
 * streamed into `${file}.1` (`0o600`), shifting older generations up to `limits.maxBackups`. The
 * retained whole-line tail (plus any bounded bytes appended during the archive copy) is written to
 * offset `0` and the file is truncated. Symlinks, non-regular files, and hardlinks are skipped
 * untouched; concurrent rotators serialize with a non-blocking advisory `flock`.
 */
export async function rotateLaunchdLogFile(
  file: string,
  limits: LaunchdLogRotationLimits = DEFAULT_PROCESS_LOG_LIMITS,
): Promise<LaunchdLogRotationOutcome> {
  assertRotationLimits(limits);
  let handle: FileHandle;
  try {
    handle = await open(
      file,
      constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return { status: 'absent', file };
    const code = errnoCodeOf(error);
    if (code === 'ELOOP') return { status: 'skipped', file, reason: 'symlink' };
    if (code === 'EISDIR' || code === 'ENXIO') {
      return { status: 'skipped', file, reason: 'not-regular-file' };
    }
    return {
      status: 'failed',
      file,
      detail: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }

  let flock: Awaited<ReturnType<typeof kernelFlock>> | null = null;
  let locked = false;
  try {
    const initial = await handle.stat();
    if (!initial.isFile()) return { status: 'skipped', file, reason: 'not-regular-file' };
    if (initial.nlink !== 1) return { status: 'skipped', file, reason: 'hardlinked' };
    if (initial.size <= limits.maxBytes) {
      return { status: 'within', file, bytes: initial.size };
    }

    flock = await kernelFlock();
    if (!flock.tryLock(handle.fd, 'exclusive')) {
      return { status: 'busy', file };
    }
    locked = true;

    const current = await handle.stat();
    if (current.size <= limits.maxBytes) {
      return { status: 'within', file, bytes: current.size };
    }

    const cut = await tailCutOffset(handle, current.size, limits.keptBytes);
    let archivedBytes = 0;
    if (limits.maxBackups > 0 && cut > 0) {
      const rawStart = Math.max(0, cut - limits.maxBytes);
      let archiveStart = rawStart;
      if (rawStart > 0) {
        const aligned = await findNextNewlineOffset(handle, rawStart, cut);
        if (aligned !== null && aligned < cut) archiveStart = aligned;
      }
      archivedBytes = await archiveLogSegment(
        handle,
        file,
        archiveStart,
        cut,
        limits.maxBackups,
      );
    }

    const latestSize = (await handle.stat()).size;
    if (latestSize < cut) {
      return { status: 'within', file, bytes: latestSize };
    }
    const maxRetained = Math.min(
      limits.maxBytes,
      Math.max(limits.keptBytes * 2, limits.keptBytes + COPY_CHUNK_BYTES),
    );
    let kept: Buffer;
    if (latestSize - cut <= maxRetained) {
      kept = await readExactRange(handle, latestSize - cut, cut);
    } else {
      const freshCut = await tailCutOffset(handle, latestSize, limits.keptBytes);
      kept = await readExactRange(handle, latestSize - freshCut, freshCut);
    }
    if (kept.length > 0) {
      await writeAllRange(handle, kept, 0);
    }
    await handle.truncate(kept.length);
    const backups = await countLogBackups(file, limits.maxBackups);
    return {
      status: 'rotated',
      file,
      previousBytes: current.size,
      keptBytes: kept.length,
      archivedBytes,
      backups,
    };
  } catch (error) {
    return {
      status: 'failed',
      file,
      detail: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  } finally {
    try {
      if (locked && flock !== null) flock.unlock(handle.fd);
    } finally {
      await handle.close();
    }
  }
}

/** Rotate every active `*.log` file directly inside a macOS `logs/process` directory. */
export async function rotateLaunchdProcessLogs(
  processLogDir: string,
  limits: LaunchdLogRotationLimits = DEFAULT_PROCESS_LOG_LIMITS,
): Promise<LaunchdLogRotationOutcome[]> {
  assertRotationLimits(limits);
  const entries = (await readdirOrEmpty(processLogDir))
    .filter((entry) => entry.endsWith('.log'))
    .sort();
  const outcomes: LaunchdLogRotationOutcome[] = [];
  for (const entry of entries) {
    outcomes.push(await rotateLaunchdLogFile(path.join(processLogDir, entry), limits));
  }
  return outcomes;
}

/** Bounded tail slice read from one regular non-symlink log file. */
export type BoundedLogFileTail =
  | {
      readonly status: 'ok';
      readonly lines: string[];
      readonly hasTrailingNewline: boolean;
      readonly bytesRead: number;
      readonly truncated: boolean;
    }
  | { readonly status: 'absent' }
  | { readonly status: 'refused'; readonly detail: string; readonly cause?: unknown };

/** Read up to `maxBytes` from the end of one regular non-symlink log file, dropping a leading partial line. */
export async function readBoundedLogFileTail(
  logPath: string,
  maxBytes: number,
): Promise<BoundedLogFileTail> {
  let handle: FileHandle;
  try {
    handle = await open(
      logPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return { status: 'absent' };
    if (errnoCodeOf(error) === 'ELOOP') {
      return {
        status: 'refused',
        detail: `log path must not be a symbolic link: ${logPath}`,
        cause: error,
      };
    }
    return {
      status: 'refused',
      detail: `failed to open log file ${logPath}`,
      cause: error,
    };
  }
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      return { status: 'refused', detail: `log path is not a regular file: ${logPath}` };
    }
    if (fileStat.size === 0) {
      return {
        status: 'ok',
        lines: [],
        hasTrailingNewline: false,
        bytesRead: 0,
        truncated: false,
      };
    }
    const readLength = Math.min(fileStat.size, maxBytes);
    const offset = fileStat.size - readLength;
    const buffer = await readExactRange(handle, readLength, offset);
    let text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    }
    if (text.length === 0) {
      return {
        status: 'ok',
        lines: [],
        hasTrailingNewline: false,
        bytesRead: buffer.length,
        truncated: offset > 0,
      };
    }
    const hasTrailingNewline = text.endsWith('\n');
    const lines = (hasTrailingNewline ? text.slice(0, -1) : text).split('\n');
    return {
      status: 'ok',
      lines,
      hasTrailingNewline,
      bytesRead: buffer.length,
      truncated: offset > 0,
    };
  } finally {
    await handle.close();
  }
}

/** Remove a deleted quick-run process's active log, staging file, and numbered backup generations. */
export async function removeLaunchdProcessLogs(logPath: string): Promise<void> {
  const dir = path.dirname(logPath);
  const base = path.basename(logPath);
  const entries = await readdirOrEmpty(dir);
  for (const entry of entries) {
    const isMatch =
      entry === base ||
      entry === `${base}.rotating` ||
      (entry.startsWith(`${base}.`) && /^\d+$/u.test(entry.slice(base.length + 1)));
    if (!isMatch) continue;
    const candidate = path.join(dir, entry);
    const info = await lstatOrNull(candidate);
    if (info?.isFile()) {
      await orNullWhenAbsent(() => unlink(candidate));
    }
  }
}
