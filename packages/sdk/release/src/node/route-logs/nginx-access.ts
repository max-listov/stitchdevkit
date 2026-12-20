import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import {
  sanitizeRouteHost,
  sanitizeRouteMethod,
  sanitizeRoutePath,
  sanitizeRouteRequestId,
} from './sanitize.ts';

const MAX_NGINX_READ_BYTES = 512 * 1024;

const MONTHS: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const COMBINED_LINE_PATTERN =
  /^(?:(?<vhost>[A-Za-z0-9._:-]+)\s+)?\S+\s+\S+\s+\S+\s+\[(?<ts>[^\]]+)\]\s+"(?<req>[^"]*)"\s+(?<status>\d{3})\s+(?:\d+|-)\s+"[^"]*"\s+"[^"]*"(?:\s+(?<tail>.*))?$/u;

const NGINX_TIME_PATTERN =
  /^(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})$/u;

const JsonNginxAccessSchema = z.object({
  time: z.union([z.string(), z.number()]).optional(),
  ts: z.union([z.string(), z.number()]).optional(),
  time_iso8601: z.string().optional(),
  msec: z.union([z.string(), z.number()]).optional(),
  host: z.string().optional(),
  http_host: z.string().optional(),
  server_name: z.string().optional(),
  method: z.string().optional(),
  request_method: z.string().optional(),
  request: z.string().optional(),
  path: z.string().optional(),
  uri: z.string().optional(),
  request_uri: z.string().optional(),
  status: z.union([z.number(), z.string()]).optional(),
  durationMs: z.union([z.number(), z.string()]).optional(),
  duration_ms: z.union([z.number(), z.string()]).optional(),
  requestTime: z.union([z.number(), z.string()]).optional(),
  request_time: z.union([z.number(), z.string()]).optional(),
  requestId: z.string().optional(),
  request_id: z.string().optional(),
});

/** Parsed raw HTTP request record extracted from one nginx access log line. */
export interface ParsedNginxAccessLine {
  readonly time: string;
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  /** Milliseconds when nginx logged `$request_time` / `durationMs`; `null` when absent. */
  readonly durationMs: number | null;
  readonly requestId: string | null;
}

/** One complete line read from an nginx access log paired with its exact file byte end offset. */
export interface NginxAccessLogLine {
  readonly text: string;
  readonly endOffset: number;
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

function parseNginxBracketTime(raw: string): string | null {
  const match = NGINX_TIME_PATTERN.exec(raw.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = MONTHS[match[2] ?? ''];
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const sign = match[7] === '-' ? -1 : 1;
  const tzHours = Number(match[8]);
  const tzMinutes = Number(match[9]);
  if (month === undefined || tzHours > 23 || tzMinutes > 59) return null;
  const offsetMs = sign * (tzHours * 60 + tzMinutes) * 60_000;
  const utcMs = Date.UTC(year, month, day, hour, minute, second) - offsetMs;
  if (!Number.isFinite(utcMs)) return null;
  return new Date(utcMs).toISOString();
}

function parseFlexibleTime(value: string | number | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) {
        const ms = numeric > 1e12 ? numeric : numeric * 1000;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? d.toISOString() : null;
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
    return parseNginxBracketTime(trimmed);
  }
  return null;
}

function parseFiniteNonNeg(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const num = typeof value === 'number' ? value : Number(value.trim());
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function splitRequestLine(rawReq: string): { method: string; path: string } | null {
  const trimmed = rawReq.trim();
  if (trimmed.length === 0) return null;
  const firstSpace = trimmed.indexOf(' ');
  if (firstSpace <= 0) return null;
  const method = trimmed.slice(0, firstSpace);
  const rest = trimmed.slice(firstSpace + 1).trimStart();
  const secondSpace = rest.indexOf(' ');
  const target = secondSpace > 0 ? rest.slice(0, secondSpace) : rest;
  return {
    method: sanitizeRouteMethod(method),
    path: sanitizeRoutePath(target),
  };
}

/**
 * Parse one nginx access log line in either JSON format or standard `combined` / `vhost_combined`
 * format. Strips query strings/fragments, never fabricates `durationMs` when absent, and falls
 * back to `fallbackHost` when the format omits a vhost column.
 */
export function parseNginxAccessLine(
  line: string,
  fallbackHost: string,
): ParsedNginxAccessLine | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith('{')) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      // tolerates: truncated or non-JSON line is ignored cleanly without failing the batch.
      return null;
    }
    const checked = JsonNginxAccessSchema.safeParse(parsedJson);
    if (!checked.success) return null;
    const data = checked.data;
    const time =
      parseFlexibleTime(data.time) ??
      parseFlexibleTime(data.ts) ??
      parseFlexibleTime(data.time_iso8601) ??
      parseFlexibleTime(data.msec);
    if (time === null) return null;

    const statusNum = parseFiniteNonNeg(data.status);
    if (statusNum === null || statusNum < 100 || statusNum > 599) return null;
    const status = Math.trunc(statusNum);

    const fromRequest = data.request ? splitRequestLine(data.request) : null;
    const rawMethod = data.method ?? data.request_method ?? fromRequest?.method;
    const rawPath = data.path ?? data.uri ?? data.request_uri ?? fromRequest?.path;
    if (!rawMethod || !rawPath) return null;

    const explicitMs =
      parseFiniteNonNeg(data.durationMs) ?? parseFiniteNonNeg(data.duration_ms);
    const requestTimeSec =
      parseFiniteNonNeg(data.requestTime) ?? parseFiniteNonNeg(data.request_time);
    const durationMs =
      explicitMs !== null
        ? roundMs(explicitMs)
        : requestTimeSec !== null
          ? roundMs(requestTimeSec * 1000)
          : null;

    const rawHost = data.host ?? data.http_host ?? data.server_name ?? fallbackHost;
    return {
      time,
      host: sanitizeRouteHost(rawHost),
      method: sanitizeRouteMethod(rawMethod),
      path: sanitizeRoutePath(rawPath),
      status,
      durationMs,
      requestId: sanitizeRouteRequestId(data.requestId ?? data.request_id),
    };
  }

  const match = COMBINED_LINE_PATTERN.exec(trimmed);
  if (!match?.groups) return null;
  const time = parseNginxBracketTime(match.groups.ts ?? '');
  if (time === null) return null;
  const req = splitRequestLine(match.groups.req ?? '');
  if (req === null) return null;
  const status = Number(match.groups.status);
  if (!Number.isSafeInteger(status) || status < 100 || status > 599) return null;

  let durationMs: number | null = null;
  let requestId: string | null = null;
  const tail = match.groups.tail?.trim();
  if (tail) {
    const rtKv = /(?:^|\s)rt=(\d+(?:\.\d+)?)\b/u.exec(tail);
    const plainRt = /^(\d+(?:\.\d+)?)(?:\s|$)/u.exec(tail);
    const rawRt = rtKv?.[1] ?? plainRt?.[1];
    if (rawRt !== undefined) {
      const sec = Number(rawRt);
      if (Number.isFinite(sec) && sec >= 0) durationMs = roundMs(sec * 1000);
    }
    const reqIdKv = /(?:^|\s)rid=([^\s"]+)/u.exec(tail);
    if (reqIdKv?.[1] !== undefined) {
      requestId = sanitizeRouteRequestId(reqIdKv[1]);
    }
  }

  const vhost = match.groups.vhost;
  const host = sanitizeRouteHost(vhost && vhost !== '-' ? vhost : fallbackHost);
  return {
    time,
    host,
    method: req.method,
    path: req.path,
    status,
    durationMs,
    requestId,
  };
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
