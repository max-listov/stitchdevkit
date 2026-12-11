/*
 * What `systemctl show` prints: `Name=value` lines, one per property, and a blank line between
 * units when several are asked for. The keys are systemd's fixed vocabulary, so this is the
 * parse of a structured output, not of a message; it still lives here so there is one reader
 * of it. A property listed twice keeps every value (a unit can carry several `ExecStart=`),
 * and `scalarProperty` answers only for a property stated exactly once.
 *
 * What `systemctl` says on stderr when a command fails is not parsed anywhere: callers ask
 * `show --property=LoadState` for the state instead of reading a refusal.
 */

/** One unit's properties, every value of each. */
export function parseProperties(stdout: string): Map<string, string[]> {
  const properties = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1);
    const values = properties.get(name);
    if (values) values.push(value);
    else properties.set(name, [value]);
  }
  return properties;
}

/** Several units' properties, one record per blank-line-separated block. */
export function parsePropertyRecords(stdout: string): Map<string, string[]>[] {
  const records: Map<string, string[]>[] = [];
  let current = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    if (line === '') {
      if (current.size > 0) records.push(current);
      current = new Map();
      continue;
    }
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1);
    const values = current.get(name);
    if (values) values.push(value);
    else current.set(name, [value]);
  }
  if (current.size > 0) records.push(current);
  return records;
}

/** The value of a property stated exactly once, or `undefined`. */
export function scalarProperty(
  properties: Map<string, string[]>,
  name: string,
): string | undefined {
  const values = properties.get(name);
  return values?.length === 1 ? values[0] : undefined;
}

const SYSTEMD_CALENDAR_TIMESTAMP =
  /^(?:[A-Za-z]{3}\s+)?(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\s+(UTC|GMT|[+-]\d{2}(?::?\d{2})?)$/u;
const SYSTEMD_UNIX_TIMESTAMP = /^@([1-9]\d{0,12})(?:\.(\d{1,6}))?$/u;

export interface SystemdRealtimeTimestamp {
  readonly iso: string;
  readonly epochUsec: number;
}

/**
 * Parses a realtime timestamp printed by `systemctl show` (`--timestamp=utc`, unambiguous numeric
 * UTC offsets, or `--timestamp=unix` `@<seconds>[.<usec>]`) into its exact UTC ISO string and
 * Unix epoch microseconds.
 *
 * Returns `null` for empty strings, `n/a`, `[not set]`, `0`, `@0`, epoch zero, zoneless values,
 * ambiguous local timezone abbreviations (e.g. `PST`, `MYT`), or calendar rollovers so callers
 * fail closed instead of guessing the host timezone.
 */
export function parseSystemdRealtimeTimestamp(
  value: string | undefined,
): SystemdRealtimeTimestamp | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed === '[not set]' ||
    trimmed === '0' ||
    trimmed === '@0' ||
    trimmed.toLowerCase() === 'n/a'
  ) {
    return null;
  }
  const unixMatch = SYSTEMD_UNIX_TIMESTAMP.exec(trimmed);
  if (unixMatch !== null) {
    const seconds = Number(unixMatch[1]);
    const fracUsec = unixMatch[2] ? Number(unixMatch[2].padEnd(6, '0')) : 0;
    if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
    const epochUsec = seconds * 1_000_000 + fracUsec;
    if (!Number.isSafeInteger(epochUsec) || epochUsec <= 0) return null;
    const date = new Date(Math.trunc(epochUsec / 1_000));
    return Number.isFinite(date.getTime())
      ? { iso: date.toISOString(), epochUsec }
      : null;
  }
  const match = SYSTEMD_CALENDAR_TIMESTAMP.exec(trimmed);
  if (match === null) return null;
  const [
    ,
    yearText,
    monthText,
    dayText,
    hourText,
    minuteText,
    secondText,
    fracText,
    zonePart,
  ] = match;
  if (
    !yearText ||
    !monthText ||
    !dayText ||
    !hourText ||
    !minuteText ||
    !secondText ||
    !zonePart
  ) {
    return null;
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const fracUsec = fracText ? Number(fracText.padEnd(6, '0')) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  /* Reject calendar rollovers such as `2026-02-31` that `Date.parse` silently shifts into March. */
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  let offsetMinutes = 0;
  if (zonePart !== 'UTC' && zonePart !== 'GMT') {
    const sign = zonePart.startsWith('-') ? -1 : 1;
    const digits = zonePart.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMins = digits.length === 4 ? Number(digits.slice(2, 4)) : 0;
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }
  const epochMsBase = calendarCheck.getTime() - offsetMinutes * 60_000;
  if (!Number.isSafeInteger(epochMsBase) || epochMsBase <= 0) return null;
  const epochUsec = epochMsBase * 1_000 + fracUsec;
  if (!Number.isSafeInteger(epochUsec) || epochUsec <= 0) return null;
  const date = new Date(Math.trunc(epochUsec / 1_000));
  return Number.isFinite(date.getTime()) ? { iso: date.toISOString(), epochUsec } : null;
}
