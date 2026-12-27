import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { HostAppsFileCursor } from './log-cursors.ts';
import { logFileOffsetAtInstant } from './log-file-instant.ts';
import {
  extractLogLineTimestamp,
  filterLogEntries,
  type HostAppsLogEntry,
} from './log-query.ts';
import type { HostAppsReadOptions } from './read-options.ts';

interface HostAppsFileEntryOffset {
  readonly startOffset: number;
  readonly endOffset: number;
}

type HostAppsFileLogRead =
  | {
      status: 'ok';
      lines: string[];
      entries: HostAppsLogEntry[];
      entryOffsets: HostAppsFileEntryOffset[];
      cursor: HostAppsFileCursor;
      olderCursor: HostAppsFileCursor;
      newerCursor: HostAppsFileCursor;
    }
  | { status: 'gap'; reason: 'source-rotated' | 'source-truncated' }
  | { status: 'unavailable' };

const MAX_BYTES = 1_048_576;
const FILTER_SCAN_MAX_BYTES = 4 * MAX_BYTES;

function isAbsentFileCursor(cursor: HostAppsFileCursor | undefined): boolean {
  return (
    cursor !== undefined &&
    cursor.dev === 0 &&
    cursor.ino === 0 &&
    cursor.offset === 0 &&
    cursor.anchorSha256 === undefined
  );
}

/** One bounded complete-line reader shared by declared runtime and manager log sources. */
export async function readHostAppsFileLog(input: {
  root: string;
  relativePath: string;
  lines: number;
  maxBytes?: number;
  cursor?: HostAppsFileCursor;
  direction?: 'older' | 'newer';
  from?: 'tail' | 'head';
  sinceMs?: number;
  match?: string;
  allowMissing?: boolean;
  options?: HostAppsReadOptions;
}): Promise<HostAppsFileLogRead> {
  input.options?.signal?.throwIfAborted();
  try {
    return await withAnchoredFilePath(
      input.root,
      input.relativePath,
      (file) => readLogFile(file, input),
      { allowLinkedRootAncestors: true },
    );
  } catch (error) {
    // tolerates: missing or inaccessible log paths surface as empty (when allowMissing) or unavailable.
    input.options?.signal?.throwIfAborted();
    if (input.allowMissing && isMissing(error)) {
      const zeroCursor: HostAppsFileCursor = { dev: 0, ino: 0, offset: 0 };
      return {
        status: 'ok',
        lines: [],
        entries: [],
        entryOffsets: [],
        cursor: zeroCursor,
        olderCursor: zeroCursor,
        newerCursor: zeroCursor,
      };
    }
    return { status: 'unavailable' };
  }
}

async function readLogFile(
  file: string,
  input: Parameters<typeof readHostAppsFileLog>[0],
): Promise<HostAppsFileLogRead> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) return { status: 'unavailable' };
    const absentSentinel = isAbsentFileCursor(input.cursor);
    const activeCursor = absentSentinel ? undefined : input.cursor;
    const resuming = input.cursor !== undefined;
    if (
      activeCursor &&
      (activeCursor.dev !== Number(stat.dev) || activeCursor.ino !== Number(stat.ino))
    )
      return { status: 'gap', reason: 'source-rotated' };
    if (activeCursor && activeCursor.offset > stat.size)
      return { status: 'gap', reason: 'source-truncated' };
    const anchor = async (offset: number) => {
      const length = Math.min(256, offset);
      const buffer = Buffer.alloc(length);
      const read = await handle.read(buffer, 0, length, offset - length);
      return sha256Hex(buffer.subarray(0, read.bytesRead));
    };
    if (
      activeCursor?.anchorSha256 &&
      (await anchor(activeCursor.offset)) !== activeCursor.anchorSha256
    )
      return { status: 'gap', reason: 'source-truncated' };

    const match =
      input.match !== undefined && input.match.length > 0 ? input.match : undefined;
    const hasFilter = input.sinceMs !== undefined || match !== undefined;
    const direction = input.direction ?? 'newer';
    const walkingOlder = resuming && direction === 'older';
    if (input.sinceMs !== undefined && !resuming && stat.mtimeMs < input.sinceMs) {
      const offset = stat.size;
      const anchorSha256 = await anchor(offset);
      const after = await handle.stat();
      const current = await lstat(path.resolve(input.root, input.relativePath));
      if (
        after.nlink !== 1 ||
        after.dev !== current.dev ||
        after.ino !== current.ino ||
        current.isSymbolicLink()
      )
        return { status: 'gap', reason: 'source-rotated' };
      if (after.size < stat.size) return { status: 'gap', reason: 'source-truncated' };
      const emptyCursor: HostAppsFileCursor = {
        dev: Number(stat.dev),
        ino: Number(stat.ino),
        offset,
        anchorSha256,
      };
      return {
        status: 'ok',
        lines: [],
        entries: [],
        entryOffsets: [],
        cursor: emptyCursor,
        olderCursor: emptyCursor,
        newerCursor: emptyCursor,
      };
    }

    const defaultCap = hasFilter ? FILTER_SCAN_MAX_BYTES : MAX_BYTES;
    const maximum =
      input.maxBytes !== undefined
        ? Math.min(defaultCap, Math.max(1, input.maxBytes))
        : defaultCap;
    const fromHead = !resuming && input.from === 'head';
    const windowEnd = walkingOlder ? (activeCursor?.offset ?? 0) : stat.size;
    const position = walkingOlder
      ? Math.max(0, windowEnd - maximum)
      : activeCursor
        ? activeCursor.offset
        : absentSentinel || fromHead
          ? fromHead && input.sinceMs !== undefined
            ? await logFileOffsetAtInstant(handle, stat.size, input.sinceMs)
            : 0
          : Math.max(0, stat.size - maximum);
    const length = Math.min(Math.max(0, windowEnd - position), maximum);
    const allocated = Buffer.alloc(length);
    const read =
      length > 0 ? await handle.read(allocated, 0, length, position) : { bytesRead: 0 };
    input.options?.signal?.throwIfAborted();
    const buffer = allocated.subarray(0, read.bytesRead);
    const trimLeadingPartial = position > 0 && (walkingOlder || (!resuming && !fromHead));
    const firstNewline = trimLeadingPartial ? buffer.indexOf(10) : -1;
    const firstCompleteByte = trimLeadingPartial
      ? firstNewline === -1
        ? buffer.length
        : firstNewline + 1
      : 0;
    const newlineOffsets: number[] = [];
    for (let index = firstCompleteByte; index < buffer.length; index++)
      if (buffer[index] === 10) newlineOffsets.push(index + 1);
    if (length === maximum && length > 0 && !newlineOffsets.length)
      return { status: 'unavailable' };

    const indexedEntries: Array<
      HostAppsLogEntry & { readonly startOffset: number; readonly endOffset: number }
    > = [];
    let lineStart = firstCompleteByte;
    for (const endOffset of newlineOffsets) {
      let lineEnd = endOffset - 1;
      if (lineEnd > lineStart && buffer[lineEnd - 1] === 13) lineEnd -= 1;
      const line = buffer.subarray(lineStart, lineEnd).toString('utf8');
      indexedEntries.push({
        ts: extractLogLineTimestamp(line),
        line,
        startOffset: position + lineStart,
        endOffset: position + endOffset,
      });
      lineStart = endOffset;
    }

    const filtered = hasFilter
      ? filterLogEntries({
          entries: indexedEntries,
          ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
          ...(match !== undefined ? { match } : {}),
        })
      : indexedEntries;

    const takeFromHead = fromHead || (resuming && !walkingOlder);
    const selected =
      input.lines === 0
        ? []
        : takeFromHead
          ? filtered.slice(0, input.lines)
          : filtered.slice(-input.lines);
    const fallbackCursorOffset = walkingOlder
      ? (activeCursor?.offset ?? 0)
      : position + (newlineOffsets.at(-1) ?? 0);
    const olderOffset =
      selected.length > 0
        ? (selected[0]?.startOffset ?? fallbackCursorOffset)
        : fallbackCursorOffset;
    const newerOffset =
      selected.length > 0
        ? (selected.at(-1)?.endOffset ?? fallbackCursorOffset)
        : fallbackCursorOffset;
    const primaryOffset = walkingOlder
      ? olderOffset
      : resuming && filtered.length > input.lines && selected.length > 0
        ? newerOffset
        : fallbackCursorOffset;

    const [anchorSha256, olderAnchorSha256, newerAnchorSha256] = await Promise.all([
      anchor(primaryOffset),
      olderOffset === primaryOffset ? Promise.resolve(null) : anchor(olderOffset),
      newerOffset === primaryOffset ? Promise.resolve(null) : anchor(newerOffset),
    ]);
    const after = await handle.stat();
    const current = await lstat(path.resolve(input.root, input.relativePath));
    if (
      after.nlink !== 1 ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      current.isSymbolicLink()
    )
      return { status: 'gap', reason: 'source-rotated' };
    if (after.size < stat.size) return { status: 'gap', reason: 'source-truncated' };
    const dev = Number(stat.dev);
    const ino = Number(stat.ino);
    const primaryCursor: HostAppsFileCursor = {
      dev,
      ino,
      offset: primaryOffset,
      anchorSha256,
    };
    const olderCursor: HostAppsFileCursor = {
      dev,
      ino,
      offset: olderOffset,
      anchorSha256: olderAnchorSha256 ?? anchorSha256,
    };
    const newerCursor: HostAppsFileCursor = {
      dev,
      ino,
      offset: newerOffset,
      anchorSha256: newerAnchorSha256 ?? anchorSha256,
    };
    return {
      status: 'ok',
      lines: selected.map((entry) => entry.line),
      entries: selected.map(({ ts, line }) => ({ ts, line })),
      entryOffsets: selected.map(({ startOffset, endOffset }) => ({
        startOffset,
        endOffset,
      })),
      cursor: primaryCursor,
      olderCursor,
      newerCursor,
    };
  } finally {
    await handle.close();
  }
}
