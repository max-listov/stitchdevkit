import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { JOURNAL_NO_ENTRIES_LINE, journalCursorOf } from '../foreign-text/journalctl.ts';
import type { HostAppsReadOptions } from './read-options.ts';

/** One structured process log entry carrying an optional UTC instant and raw payload line. */
export const HostAppsLogEntrySchema = z.strictObject({
  ts: UtcInstantSchema.nullable(),
  line: z.string(),
});

export type HostAppsLogEntry = z.infer<typeof HostAppsLogEntrySchema>;

/** Query and cancellation options for bounded host-apps log reads. */
export interface HostAppsLogQueryOptions extends HostAppsReadOptions {
  /** Include only entries at or after this ISO-8601 instant or compact duration (e.g. `15m`, `1h`). */
  since?: string;
  /** Include only entries whose payload line contains this literal substring. */
  match?: string;
}

/** One parsed `journalctl --output=json` record with its journal cursor when emitted. */
interface ParsedJournalJsonEntry extends HostAppsLogEntry {
  readonly cursor: string | null;
}

const MAX_SINCE_DURATION_MS = 3_650 * 86_400_000;
const MIN_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_EPOCH_MS = Date.UTC(2100, 0, 1);

const ISO_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/u;
const LEADING_ISO_PATTERN =
  /^\[?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))\]?(?:\s|$)/u;
const DURATION_WHOLE_PATTERN = /^(?:\d+(?:ms|s|m|h|d))+$/u;
const DURATION_PART_PATTERN = /(\d+)(ms|s|m|h|d)/gu;

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const JsonLogTimestampSchema = z.object({
  ts: z.union([z.string(), z.number()]).optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
  time: z.union([z.string(), z.number()]).optional(),
});

const JournalJsonLineSchema = z.object({
  MESSAGE: z
    .union([z.string(), z.array(z.number().int().min(0).max(255)), z.null()])
    .optional(),
  __REALTIME_TIMESTAMP: z.union([z.string(), z.number()]).optional(),
  __CURSOR: z.string().min(1).optional(),
});

function parseStrictIsoInstant(raw: string): Date | null {
  const match = ISO_INSTANT_PATTERN.exec(raw);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const zone = match[8];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    zone === undefined
  ) {
    return null;
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  const parsedMs = Date.parse(raw);
  return Number.isFinite(parsedMs) ? new Date(parsedMs) : null;
}

function parseCompactDurationMs(raw: string): number | null {
  if (!DURATION_WHOLE_PATTERN.test(raw)) return null;
  let totalMs = 0;
  for (const part of raw.matchAll(DURATION_PART_PATTERN)) {
    const amount = Number(part[1]);
    const unit = part[2];
    const multiplier = unit === undefined ? undefined : DURATION_UNIT_MS[unit];
    if (!Number.isSafeInteger(amount) || amount <= 0 || multiplier === undefined) {
      return null;
    }
    totalMs += amount * multiplier;
    if (!Number.isSafeInteger(totalMs) || totalMs > MAX_SINCE_DURATION_MS) return null;
  }
  return totalMs > 0 ? totalMs : null;
}

/**
 * Parse a `--since` query value into an exact UTC `Date`, or `null` when malformed.
 *
 * Accepts either a strict ISO-8601 instant with explicit timezone (`2026-12-11T12:00:00Z`,
 * `2026-12-11T16:00:00+04:00`) or a positive compact duration (`30s`, `15m`, `1h`, `1h30m`, `2d`).
 */
export function parseLogSinceInstant(raw: string, now: Date = new Date()): Date | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  const iso = parseStrictIsoInstant(trimmed);
  if (iso !== null) return iso;
  const durationMs = parseCompactDurationMs(trimmed);
  if (durationMs === null) return null;
  const targetMs = now.getTime() - durationMs;
  return Number.isFinite(targetMs) ? new Date(targetMs) : null;
}

/** Whether `raw` is a syntactically valid `--since` ISO-8601 instant or compact duration. */
export function isValidLogSinceQuery(raw: string): boolean {
  return parseLogSinceInstant(raw, new Date(Date.UTC(2026, 0, 1))) !== null;
}

/**
 * The `journalctl` arguments that find `match` as a literal, case-sensitive substring of an entry's
 * message across the whole window asked for, so `--lines` bounds what is found, not what is looked
 * at. Reading the last 5,000 entries and filtering them found 22 of 210 matches in a day of a busy
 * unit, and said nothing about the rest.
 *
 * The read runs newest first (`--reverse`), and the caller turns the answer oldest first: with
 * `--lines` and `--grep` together and no `--reverse`, `journalctl` (systemd 259) prints the newest
 * matches newest first, and entries of one burst share their millisecond, so no sort can repair it.
 */
export function journalctlNewestMatchesArgs(match: string): string[] {
  return [
    '--case-sensitive=true',
    `--grep=${match.replace(/[\\^$.|?*+()[\]{}]/gu, '\\$&')}`,
    '--reverse',
  ];
}

/** Format an instant for `journalctl --since` using an unambiguous UTC string valid on systemd 240+. */
export function formatJournalctlSinceUtc(instant: Date): string {
  const iso = instant.toISOString();
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 23);
  return `${datePart} ${timePart}000 UTC`;
}

function parseTimestampField(value: string | number | undefined): string | null {
  if (typeof value === 'string') {
    const parsed = parseStrictIsoInstant(value.trim());
    return parsed === null ? null : parsed.toISOString();
  }
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_EPOCH_MS &&
    value <= MAX_EPOCH_MS
  ) {
    return new Date(Math.trunc(value)).toISOString();
  }
  return null;
}

/** Extract a UTC ISO-8601 timestamp from an NDJSON or ISO-prefixed process log line, or `null`. */
export function extractLogLineTimestamp(line: string): string | null {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const parsedJson: unknown = JSON.parse(trimmed);
      const checked = JsonLogTimestampSchema.safeParse(parsedJson);
      if (checked.success) {
        return (
          parseTimestampField(checked.data.ts) ??
          parseTimestampField(checked.data.timestamp) ??
          parseTimestampField(checked.data.time)
        );
      }
    } catch {
      // tolerates: non-JSON or truncated line starting with `{` simply carries no structured timestamp.
    }
  }
  const leading = LEADING_ISO_PATTERN.exec(trimmed);
  if (leading?.[1] !== undefined) {
    const parsed = parseStrictIsoInstant(leading[1]);
    if (parsed !== null) return parsed.toISOString();
  }
  return null;
}

/** Filter structured log entries by optional `sinceMs` cutoff and literal substring `match`. */
export function filterLogEntries<T extends HostAppsLogEntry>(input: {
  readonly entries: readonly T[];
  readonly sinceMs?: number;
  readonly match?: string;
}): T[] {
  const { entries, sinceMs, match } = input;
  let scoped: readonly T[] = entries;
  if (sinceMs !== undefined) {
    const parsedTimes = entries.map((entry) =>
      entry.ts === null ? null : Date.parse(entry.ts),
    );
    const hasAnyTimestamp = parsedTimes.some((ms) => ms !== null && Number.isFinite(ms));
    if (hasAnyTimestamp) {
      const kept: T[] = [];
      let lastKnownMs: number | null = null;
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const ms = parsedTimes[index] ?? null;
        if (entry === undefined) continue;
        if (ms !== null && Number.isFinite(ms)) {
          lastKnownMs = ms;
          if (ms >= sinceMs) kept.push(entry);
        } else if (lastKnownMs !== null && lastKnownMs >= sinceMs) {
          kept.push(entry);
        }
      }
      scoped = kept;
    }
  }
  if (match === undefined || match.length === 0) return [...scoped];
  return scoped.filter((entry) => entry.line.includes(match));
}

function decodeJournalMessage(
  value: string | readonly number[] | null | undefined,
): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(value));
  }
  return '';
}

function parseRealtimeTimestampUsec(value: string | number | undefined): string | null {
  if (value === undefined) return null;
  const raw = typeof value === 'number' ? String(Math.trunc(value)) : value.trim();
  if (!/^\d+$/u.test(raw)) return null;
  const ms = Number(BigInt(raw) / 1_000n);
  if (!Number.isSafeInteger(ms) || ms < 0) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Parse `journalctl --output=json --output-fields=MESSAGE --show-cursor` stdout into
 * syslog-header-free process log entries and the trailing journal cursor.
 */
export function parseJournalJsonOutput(stdout: string): {
  readonly entries: ParsedJournalJsonEntry[];
  readonly tailCursor: string | null;
} {
  const entries: ParsedJournalJsonEntry[] = [];
  let tailCursor: string | null = null;
  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed === JOURNAL_NO_ENTRIES_LINE) continue;
    const explicitCursor = journalCursorOf(trimmed);
    if (explicitCursor !== null) {
      tailCursor = explicitCursor;
      continue;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      // tolerates: non-JSON diagnostic line emitted by journalctl is ignored rather than aborting the slice.
      continue;
    }
    const checked = JournalJsonLineSchema.safeParse(parsedJson);
    if (!checked.success) continue;
    const entryCursor = checked.data.__CURSOR ?? null;
    if (entryCursor !== null) tailCursor = entryCursor;
    entries.push({
      ts: parseRealtimeTimestampUsec(checked.data.__REALTIME_TIMESTAMP),
      line: decodeJournalMessage(checked.data.MESSAGE),
      cursor: entryCursor,
    });
  }
  return { entries, tailCursor };
}

/** Normalize journal driver output (with or without structured `entries`) and apply query filters. */
export function normalizeDriverJournalEntries(input: {
  readonly observed: { readonly lines: string[]; readonly entries?: HostAppsLogEntry[] };
  readonly boundedLines: number;
  readonly resuming: boolean;
  readonly sinceMs?: number;
  readonly match?: string;
}): HostAppsLogEntry[] {
  const rawEntries: HostAppsLogEntry[] =
    input.observed.entries !== undefined
      ? input.observed.entries
      : input.observed.lines.map((line) => ({
          ts: extractLogLineTimestamp(line),
          line,
        }));
  const filtered =
    input.sinceMs !== undefined || (input.match !== undefined && input.match.length > 0)
      ? filterLogEntries({
          entries: rawEntries,
          ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
          ...(input.match !== undefined ? { match: input.match } : {}),
        })
      : rawEntries;
  return input.resuming
    ? filtered.slice(0, input.boundedLines)
    : filtered.slice(-input.boundedLines);
}
