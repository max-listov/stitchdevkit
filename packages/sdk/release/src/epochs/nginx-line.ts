import { strictUtcMs } from '../../../src/calendar-date.ts';
import { wallClockToInstant } from './nginx-time.ts';
import {
  NORMALIZE_INPUT_CHARS,
  normalizePath,
  normalizeText,
  truncateText,
} from './signature.ts';
import type { EpochSeverity } from './window-contract.ts';

interface NginxAccessEntry {
  /** Epoch milliseconds, with the writer's own offset applied. */
  at: number;
  status: number;
  method: string;
  /** The request path with its query removed and identifiers normalised. */
  route: string;
}

interface NginxErrorEntry {
  at: number;
  severity: EpochSeverity;
  signature: string;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const MINUTE_MS = 60_000;
const ROUTE_MAX_CHARS = 120;
const NO_ROUTE = '-';

/**
 * `combined` and `vhost_combined` (a leading `host:port`) access lines:
 * `addr - user [dd/Mon/yyyy:HH:MM:SS +zzzz] "METHOD target HTTP/x" status ...`.
 * The optional first token is what tells the two apart; the `- user [` anchor fixes the rest.
 */
const ACCESS_LINE =
  /^(?:\S+ )?\S+ - \S+ \[(?<day>\d\d)\/(?<month>[A-Z][a-z]{2})\/(?<year>\d{4}):(?<hour>\d\d):(?<minute>\d\d):(?<second>\d\d) (?<sign>[+-])(?<offsetHours>\d\d)(?<offsetMinutes>\d\d)\] "(?<request>[^"]*)" (?<status>\d{3}) /;

const ERROR_LINE =
  /^(?<year>\d{4})\/(?<month>\d\d)\/(?<day>\d\d) (?<hour>\d\d):(?<minute>\d\d):(?<second>\d\d) \[(?<level>debug|info|notice|warn|error|crit|alert|emerg)\] \d+#\d+: (?:\*\d+ )?(?<message>.*)$/;

const HTTP_METHOD = /^[A-Z]{3,10}$/;
const MIN_STATUS = 100;
const MAX_STATUS = 599;

const ERROR_SEVERITIES: ReadonlyMap<string, EpochSeverity> = new Map([
  ['debug', 'debug'],
  ['info', 'info'],
  ['notice', 'info'],
  ['warn', 'warn'],
  ['error', 'error'],
  ['crit', 'fatal'],
  ['alert', 'fatal'],
  ['emerg', 'fatal'],
]);

/**
 * The path of a request target with no query and every segment that is not a route word
 * replaced by `<id>`. A target that is not an origin-form path (`*`, `host:443`, an absolute
 * URL a scanner sent) has no route.
 */
function routeOf(target: string): string {
  if (!target.startsWith('/')) return NO_ROUTE;
  return truncateText(
    normalizePath(target.slice(0, NORMALIZE_INPUT_CHARS)),
    ROUTE_MAX_CHARS,
  );
}

const MAX_OFFSET_HOURS = 23;
const MAX_OFFSET_MINUTES = 59;

/** Wall-clock fields of a match as epoch milliseconds, as if they were UTC, rejecting invalid dates/times. */
function wallClockMs(
  fields: Readonly<Record<string, string | undefined>>,
  month: number,
): number | undefined {
  const { year, day, hour, minute, second } = fields;
  return strictUtcMs(
    Number(year),
    month,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
}

export function parseNginxAccessLine(line: string): NginxAccessEntry | undefined {
  const fields = ACCESS_LINE.exec(line)?.groups;
  if (!fields) return undefined;
  const status = Number(fields.status);
  const monthIndex = MONTHS.indexOf(fields.month ?? '');
  if (monthIndex === -1 || status < MIN_STATUS || status > MAX_STATUS) return undefined;
  const offsetHours = Number(fields.offsetHours);
  const offsetMinutes = Number(fields.offsetMinutes);
  if (offsetHours > MAX_OFFSET_HOURS || offsetMinutes > MAX_OFFSET_MINUTES)
    return undefined;
  const wallMs = wallClockMs(fields, monthIndex + 1);
  if (wallMs === undefined) return undefined;
  const offsetMs = (offsetHours * 60 + offsetMinutes) * MINUTE_MS;
  const [verb = '', target = ''] = (fields.request ?? '').split(' ');
  return {
    at: wallMs + (fields.sign === '-' ? offsetMs : -offsetMs),
    status,
    method: HTTP_METHOD.test(verb) ? verb : NO_ROUTE,
    route: routeOf(target),
  };
}

/**
 * The error log stamps wall-clock time with no offset, so the IANA zone of the host that
 * wrote it comes from the caller; the process's own locale is never assumed.
 */
export function parseNginxErrorLine(
  line: string,
  timeZone: string,
): NginxErrorEntry | undefined {
  const fields = ERROR_LINE.exec(line)?.groups;
  if (!fields) return undefined;
  const wallMs = wallClockMs(fields, Number(fields.month));
  if (wallMs === undefined) return undefined;
  const signature = normalizeText(fields.message ?? '');
  if (signature === '') return undefined;
  return {
    at: wallClockToInstant(timeZone, wallMs),
    severity: ERROR_SEVERITIES.get(fields.level ?? '') ?? 'info',
    signature,
  };
}
