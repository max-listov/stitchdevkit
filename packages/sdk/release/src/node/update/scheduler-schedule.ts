import { parseJsonOrNull } from '../../../../src/index.ts';
import {
  NODE_UPDATE_CALENDAR_MINUTES,
  NODE_UPDATE_INTERVAL_SECONDS,
} from './scheduler-policy.ts';

/**
 * The next calendar slot strictly after `now` for the minute marks launchd runs on.
 *
 * Launchd evaluates `StartCalendarInterval` in the machine's local clock; stepping in local
 * minutes and returning ISO UTC keeps both exact: the returned instant names the exact slot
 * launchd wakes on, even in time zones with half-hour offsets.
 */
export function nextCalendarUpdateAt(
  now: Date,
  minutes: readonly number[] = NODE_UPDATE_CALENDAR_MINUTES,
): string {
  const sorted = [...minutes].sort((left, right) => left - right);
  const firstMinute = sorted[0];
  if (firstMinute === undefined) {
    throw new Error('node-update-calendar-minutes-empty');
  }
  const currentMinute = now.getMinutes();
  const nextMinute = sorted.find((minute) => minute > currentMinute);
  const target = new Date(now.getTime());
  if (nextMinute !== undefined) {
    target.setMinutes(nextMinute, 0, 0);
  } else {
    target.setHours(target.getHours() + 1, firstMinute, 0, 0);
  }
  return target.toISOString();
}

/**
 * The next calendar slot strictly after `now` in UTC for the minute marks launchd runs on.
 *
 * Used when inferring a remote node's fallback slot without knowing its local time zone:
 * stepping in UTC keeps `:00/:15/:30/:45` aligned regardless of the caller's local offset
 * or daylight-saving transitions.
 */
export function nextCalendarUpdateAtUtc(
  now: Date,
  minutes: readonly number[] = NODE_UPDATE_CALENDAR_MINUTES,
): string {
  const sorted = [...minutes].sort((left, right) => left - right);
  const firstMinute = sorted[0];
  if (firstMinute === undefined) {
    throw new Error('node-update-calendar-minutes-empty');
  }
  const currentMinute = now.getUTCMinutes();
  const nextMinute = sorted.find((minute) => minute > currentMinute);
  const target = new Date(now.getTime());
  if (nextMinute !== undefined) {
    target.setUTCMinutes(nextMinute, 0, 0);
  } else {
    target.setUTCHours(target.getUTCHours() + 1, firstMinute, 0, 0);
  }
  return target.toISOString();
}

const SYSTEMD_TIMESTAMP =
  /^(?:[A-Za-z]{3}\s+)?(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+(UTC|GMT|[+-]\d{2}(?::?\d{2})?)$/u;

/**
 * Parses `systemctl list-timers <timer> --output=json` for `timerUnit` into a UTC ISO instant.
 *
 * Works for both monotonic (`OnBootSec`/`OnUnitActiveSec`) and calendar timers in every timezone
 * because systemd reports `next` as Unix epoch microseconds. Returns `null` when the unit is
 * absent, inactive, or carries a missing/non-positive timestamp.
 */
export function parseSystemdListTimersNext(
  raw: string,
  timerUnit: string,
): string | null {
  const parsed = parseJsonOrNull(raw);
  if (!Array.isArray(parsed)) return null;
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const unit = 'unit' in entry ? entry.unit : undefined;
    if (unit !== timerUnit) continue;
    const next = 'next' in entry ? entry.next : undefined;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= 0) {
      return null;
    }
    const instant = new Date(Math.trunc(next / 1000));
    return Number.isFinite(instant.getTime()) ? instant.toISOString() : null;
  }
  return null;
}

/**
 * Parses `systemctl show --property=NextElapseUSecRealtime --value --timestamp=utc` into a UTC
 * ISO instant.
 *
 * Accepts unambiguous offsets (`UTC`, `GMT`, `+04`, `+0800`, `+08:00`, `-0500`) and returns
 * `null` for `n/a`, empty output, or ambiguous local abbreviations so callers never guess a
 * timestamp.
 */
export function parseSystemdNextElapse(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'n/a') return null;
  const match = SYSTEMD_TIMESTAMP.exec(trimmed);
  if (match === null) return null;
  const [, datePart, timePart, zonePart] = match;
  if (!datePart || !timePart || !zonePart) return null;
  const zone =
    zonePart === 'UTC' || zonePart === 'GMT'
      ? 'Z'
      : zonePart.length === 3
        ? `${zonePart}:00`
        : zonePart.includes(':')
          ? zonePart
          : `${zonePart.slice(0, 3)}:${zonePart.slice(3)}`;
  const parsed = Date.parse(`${datePart}T${timePart}${zone}`);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

/**
 * Determines the next automatic update attempt for a node with an active scheduler.
 *
 * Uses the node's own reported `nextRunAt` first; when reading an earlier node whose status
 * omits `nextRunAt`, computes the next UTC calendar slot for launchd (`0, 15, 30, 45`) or
 * projects `lastCheckedAt + intervalSeconds` for systemd when that instant is still ahead.
 */
export function inferScheduledNextRunAt(input: {
  scheduler: {
    status: string;
    manager: 'launchd' | 'systemd';
    intervalSeconds: number;
    nextRunAt?: string | null;
  };
  lastCheckedAt?: string | null;
  now?: Date;
}): string | null {
  if (input.scheduler.status !== 'scheduled') return null;
  if (input.scheduler.nextRunAt) return input.scheduler.nextRunAt;
  const now = input.now ?? new Date();
  if (input.scheduler.manager === 'launchd') {
    return nextCalendarUpdateAtUtc(now);
  }
  if (input.lastCheckedAt) {
    const parsed = Date.parse(input.lastCheckedAt);
    const intervalSeconds =
      input.scheduler.intervalSeconds > 0
        ? input.scheduler.intervalSeconds
        : NODE_UPDATE_INTERVAL_SECONDS;
    if (Number.isFinite(parsed)) {
      const candidate = parsed + intervalSeconds * 1_000;
      if (candidate > now.getTime()) return new Date(candidate).toISOString();
    }
  }
  return null;
}
