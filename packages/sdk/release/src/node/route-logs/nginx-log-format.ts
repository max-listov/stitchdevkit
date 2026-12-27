/*
 * One reader of nginx access logs: it is given the `log_format` a log is written in and finds each value where
 * the format puts it. Nothing is guessed from the look of a line or from the names a JSON format gives its
 * keys, so a format nobody has seen before is read like any other.
 */

/** What one line of an access log says; `null` for what its format does not write or nginx had no value for. */
export interface NginxLogLine {
  /** When the request ended, as a UTC instant. */
  readonly at: string | null;
  readonly status: number | null;
  readonly method: string | null;
  /** The target as it was asked for, its query included: a reader that shows it removes what must not be shown. */
  readonly path: string | null;
  readonly host: string | null;
  readonly requestId: string | null;
  readonly agent: string | null;
  readonly durationMs: number | null;
}

/** The format nginx knows without a declaration, and the one of an `access_log` that names none. */
export const NGINX_COMBINED_FORMAT =
  '$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent"';

const VARIABLE = /\$(?:\{(\w+)\}|(\w+))/gu;

/** A variable and the text between it and the next one; variables that touch cannot be told apart. */
interface FormatPart {
  readonly variable: string | null;
  readonly after: string;
}

function partsOf(format: string): { before: string; parts: FormatPart[] } {
  const found = [...format.matchAll(VARIABLE)];
  const parts: FormatPart[] = [];
  for (const [index, match] of found.entries()) {
    const after = format.slice(match.index + match[0].length, found[index + 1]?.index);
    const touching = index > 0 && parts.at(-1)?.after === '';
    if (touching) parts.pop();
    parts.push({ variable: touching ? null : (match[1] ?? match[2] ?? null), after });
  }
  return { before: format.slice(0, found[0]?.index), parts };
}

/** What several upstreams answered stands in one value: `0.010, 0.020 : 0.005`. */
const UPSTREAM_VALUES = /[^\s,]*(?:(?:, | : )[^\s,]+)*/uy;

/** Where a value ends, `-1` when the line does not go on as the format does. */
function endOfValue(line: string, start: number, part: FormatPart): number {
  if (part.after === '') return line.length;
  if (part.after.startsWith('"')) {
    /* nginx escapes a quote inside a quoted value, and the backslash before it. */
    for (let at = start; at < line.length; at += line[at] === '\\' ? 2 : 1)
      if (line.startsWith(part.after, at)) return at;
    return -1;
  }
  if (part.variable?.startsWith('upstream_')) {
    UPSTREAM_VALUES.lastIndex = start;
    const end = start + (UPSTREAM_VALUES.exec(line)?.[0].length ?? 0);
    if (line.startsWith(part.after, end)) return end;
  }
  return line.indexOf(part.after, start);
}

const ESCAPED = /((?:\\x[0-9A-F]{2})+)|\\u([0-9A-F]{4})|\\(.)/giu;
const CONTROLS: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
};

/** The value before nginx escaped it: by the byte as it does by default, or as JSON. */
const unescaped = (value: string): string =>
  value.replace(ESCAPED, (_, bytes?: string, unit?: string, character?: string) => {
    if (bytes !== undefined)
      return new TextDecoder().decode(
        Uint8Array.from(bytes.split('\\x').slice(1), (byte) => Number.parseInt(byte, 16)),
      );
    if (unit !== undefined) return String.fromCharCode(Number.parseInt(unit, 16));
    return CONTROLS[character ?? ''] ?? character ?? '';
  });

const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec';
const LOCAL_TIME =
  /^(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/u;

const instantOf = (milliseconds: number): string | null =>
  Number.isFinite(milliseconds) && Math.abs(milliseconds) <= 8.64e15
    ? new Date(milliseconds).toISOString()
    : null;

function localInstant(text: string): string | null {
  const [, day, month = '', year, time, hours, minutes] = LOCAL_TIME.exec(text) ?? [];
  const index = MONTHS.indexOf(month);
  if (day === undefined || index % 3 !== 0) return null;
  const number = String(index / 3 + 1).padStart(2, '0');
  return instantOf(Date.parse(`${year}-${number}-${day}T${time}${hours}:${minutes}`));
}

const numberOf = (text: string | null): number | null =>
  text !== null && /^\d+(?:\.\d+)?$/u.test(text) ? Number(text) : null;

const REQUEST_LINE = /^([A-Za-z_-]+) (\S.*?)(?: HTTP\/\d(?:\.\d)?)?$/u;

function readLine(values: ReadonlyMap<string, string>): NginxLogLine {
  const said = (...names: string[]): string | null =>
    names.map((name) => values.get(name)).find((value) => value !== undefined) ?? null;
  const seconds = numberOf(said('msec'));
  const iso = said('time_iso8601');
  const local = said('time_local');
  const status = numberOf(said('status'));
  const took = numberOf(said('request_time'));
  const [, method = null, target = null] = REQUEST_LINE.exec(said('request') ?? '') ?? [];
  return {
    at:
      (seconds === null ? null : instantOf(Math.round(seconds * 1000))) ??
      (iso === null ? null : instantOf(Date.parse(iso))) ??
      (local === null ? null : localInstant(local)),
    status: status !== null && status >= 100 && status <= 599 ? status : null,
    method: said('request_method') ?? method,
    path: said('request_uri') ?? target ?? said('uri', 'document_uri'),
    host: said('host', 'http_host', 'server_name'),
    requestId: said('request_id', 'http_x_request_id'),
    agent: said('http_user_agent'),
    durationMs: took === null ? null : Math.round(took * 1000),
  };
}

/**
 * A reader of the lines a `log_format` writes. `format` is the text of the directive with its parts joined, as
 * nginx joins them, whatever escaping it declares. A line the format could not have written reads as `null`.
 */
export function nginxLineReader(format: string): (line: string) => NginxLogLine | null {
  const { before, parts } = partsOf(format);
  return (line) => {
    if (parts.length === 0 || !line.startsWith(before)) return null;
    const values = new Map<string, string>();
    let at = before.length;
    for (const part of parts) {
      const end = endOfValue(line, at, part);
      if (end === -1) return null;
      const value = line.slice(at, end);
      if (part.variable !== null && value !== '' && value !== '-')
        values.set(part.variable, unescaped(value));
      at = end + part.after.length;
    }
    return at === line.length ? readLine(values) : null;
  };
}
