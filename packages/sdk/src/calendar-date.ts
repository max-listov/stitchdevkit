/**
 * Strict Gregorian calendar date and UTC/ISO instant parsing.
 *
 * JavaScript's `Date.parse` and `Date.UTC` silently roll impossible dates forward
 * (`2026-02-31` becomes `2026-03-03`), which turns malformed journal headers, slice
 * timestamps or log lines into plausible dates inside another day's window. These
 * helpers validate every calendar and clock field before computing epoch milliseconds,
 * and stay free of runtime-specific imports so browser-safe entrypoints can share them.
 */

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MINUTE_MS = 60_000;
const MAX_OFFSET_HOURS = 23;
const MAX_OFFSET_MINUTES = 59;

const UTC_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?Z$/;

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

/** Whether `(year, month, day)` is a real Gregorian calendar date (`month` is 1..12). */
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day))
    return false;
  if (year < 0 || month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

/**
 * Epoch milliseconds for a UTC wall-clock tuple (`month` is 1..12), or `undefined` when
 * any calendar or clock field is out of range (no rollover).
 */
export function strictUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
  millisecond = 0,
): number | undefined {
  if (!isValidCalendarDate(year, month, day)) return undefined;
  if (
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59 ||
    !Number.isInteger(millisecond) ||
    millisecond < 0 ||
    millisecond > 999
  )
    return undefined;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  if (year < 100) {
    const date = new Date(ms);
    date.setUTCFullYear(year);
    const adjusted = date.getTime();
    return Number.isFinite(adjusted) ? adjusted : undefined;
  }
  return Number.isFinite(ms) ? ms : undefined;
}

function fractionalMilliseconds(fraction: string | undefined): number {
  if (fraction === undefined) return 0;
  return Number(fraction.padEnd(3, '0').slice(0, 3));
}

/**
 * Strict parser for UTC instants (`YYYY-MM-DDTHH:MMZ`, `:SSZ`, `.fff...Z`).
 * Rejects impossible dates and out-of-range clock fields instead of rolling them forward.
 */
export function parseStrictUtcInstant(value: string): number | undefined {
  const match = UTC_INSTANT.exec(value);
  if (!match) return undefined;
  return strictUtcMs(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    match[6] === undefined ? 0 : Number(match[6]),
    fractionalMilliseconds(match[7]),
  );
}

/**
 * Strict parser for ISO-8601 instants with an explicit `Z` or `±HH:MM` / `±HHMM` offset.
 * Rejects impossible calendar dates, out-of-range clock fields and invalid timezone offsets.
 */
export function parseStrictIsoInstant(value: string): number | undefined {
  const match = ISO_INSTANT.exec(value);
  if (!match) return undefined;
  const utcMs = strictUtcMs(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    match[6] === undefined ? 0 : Number(match[6]),
    fractionalMilliseconds(match[7]),
  );
  if (utcMs === undefined) return undefined;
  if (match[8] !== undefined) return utcMs;
  const offsetHours = Number(match[10]);
  const offsetMinutes = Number(match[11]);
  if (offsetHours > MAX_OFFSET_HOURS || offsetMinutes > MAX_OFFSET_MINUTES)
    return undefined;
  const offsetMs = (offsetHours * 60 + offsetMinutes) * MINUTE_MS;
  return match[9] === '-' ? utcMs + offsetMs : utcMs - offsetMs;
}
