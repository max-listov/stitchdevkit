import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { isMissing } from '../../../../src/fs-presence.ts';

const MAX_NGINX_READ_BYTES = 512 * 1024;

/** One complete line read from an nginx access log paired with its exact file byte end offset. */
export interface NginxAccessLogLine {
  readonly text: string;
  readonly endOffset: number;
}

/** Result of reading new or trailing lines from one nginx access log file safely with `O_NOFOLLOW`. */
export type NginxAccessFileRead =
  | {
      readonly status: 'ok';
      readonly inode: string;
      readonly resumeOffset: number;
      readonly nextOffset: number;
      readonly rotated: boolean;
      readonly hasMore: boolean;
      readonly lines: readonly NginxAccessLogLine[];
    }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable'; readonly detail: string };

/**
 * Safely read trailing or cursor-incremental lines from an nginx access log file without following
 * symlinks (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`) and strictly capped to `maxBytes`.
 *
 * Returns exact byte end offsets per line so callers trimming by `limit` or `maxBytes` can rewind
 * `nextCursor` without skipping unread lines, and paginates forward without falsely flagging
 * `rotated: true` when a single inode grows by more than `maxBytes` between polls.
 */
export async function readNginxAccessLogFile(input: {
  readonly file: string;
  readonly previous?: { readonly inode: string; readonly offset: number };
  readonly maxBytes?: number;
}): Promise<NginxAccessFileRead> {
  const maxBytes = Math.max(
    1024,
    Math.min(input.maxBytes ?? MAX_NGINX_READ_BYTES, MAX_NGINX_READ_BYTES),
  );
  let handle: FileHandle;
  try {
    handle = await open(
      input.file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) return { status: 'absent' };
    return {
      status: 'unreadable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { status: 'unreadable', detail: `${input.file} is not a regular file` };
    }
    const inode = `${info.dev}:${info.ino}`;
    const fileSize = info.size;
    let rotated = false;
    let jumpedMidFile = false;
    let startOffset = 0;
    let toRead = 0;

    if (input.previous !== undefined) {
      if (input.previous.inode !== inode || fileSize < input.previous.offset) {
        rotated = true;
        startOffset = Math.max(0, fileSize - maxBytes);
        jumpedMidFile = startOffset > 0;
        toRead = Math.max(0, fileSize - startOffset);
      } else {
        startOffset = input.previous.offset;
        toRead = Math.min(maxBytes, Math.max(0, fileSize - startOffset));
      }
    } else {
      startOffset = Math.max(0, fileSize - maxBytes);
      jumpedMidFile = startOffset > 0;
      toRead = Math.max(0, fileSize - startOffset);
    }

    if (toRead === 0) {
      return {
        status: 'ok',
        inode,
        resumeOffset: startOffset,
        nextOffset: startOffset,
        rotated,
        hasMore: false,
        lines: [],
      };
    }

    const buffer = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        toRead - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    const chunk = buffer.subarray(0, totalRead);
    const lastNewline = chunk.lastIndexOf(0x0a);
    const partialOnly =
      lastNewline < 0 && totalRead < maxBytes && input.previous !== undefined && !rotated;
    if (partialOnly) {
      return {
        status: 'ok',
        inode,
        resumeOffset: startOffset,
        nextOffset: startOffset,
        rotated,
        hasMore: false,
        lines: [],
      };
    }

    const completeEnd = lastNewline >= 0 ? lastNewline + 1 : totalRead;
    const nextOffset = startOffset + completeEnd;
    const hasMore = nextOffset < fileSize;
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const lines: NginxAccessLogLine[] = [];

    let cursor = 0;
    if (jumpedMidFile) {
      const firstNewline = chunk.indexOf(0x0a);
      if (firstNewline < 0) {
        return {
          status: 'ok',
          inode,
          resumeOffset: nextOffset,
          nextOffset,
          rotated,
          hasMore,
          lines: [],
        };
      }
      cursor = firstNewline + 1;
    }
    const resumeOffset = startOffset + cursor;

    while (cursor < completeEnd) {
      const nl = chunk.indexOf(0x0a, cursor);
      const lineEnd = nl >= 0 && nl < completeEnd ? nl : completeEnd;
      const endOffset =
        nl >= 0 && nl < completeEnd ? startOffset + nl + 1 : startOffset + completeEnd;
      if (lineEnd > cursor) {
        const text = decoder.decode(chunk.subarray(cursor, lineEnd));
        if (text.length > 0) {
          lines.push({ text, endOffset });
        }
      }
      cursor = nl >= 0 && nl < completeEnd ? nl + 1 : completeEnd;
    }

    return { status: 'ok', inode, resumeOffset, nextOffset, rotated, hasMore, lines };
  } catch (error) {
    return {
      status: 'unreadable',
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await handle.close();
  }
}
