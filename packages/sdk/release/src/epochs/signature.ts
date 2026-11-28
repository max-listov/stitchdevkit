import {
  type EpochSeverity,
  EpochSeveritySchema,
  type EpochWindowResult,
} from './window-contract.ts';

/**
 * A signature is a log record with everything variable taken out, so that "the same
 * complaint" counts as one thing across a month of logs. It is also the only form in which
 * log text reaches a result: normalisation removes identifiers, addresses, secrets and
 * numbers, and `assertNoRawPersonalData` refuses a result in which one survived anyway.
 */
export const SIGNATURE_MAX_CHARS = 160;
/** Far above any signature (160) and any line's meaningful head: a call costs this much at most, whatever the line. */
export const NORMALIZE_INPUT_CHARS = 2000;

export function severityRank(severity: EpochSeverity): number {
  return EpochSeveritySchema.options.indexOf(severity);
}

const WARN_RANK = severityRank('warn');

/** Warn and worse: the records whose first appearance means the system said something new. */
export function isSevere(severity: EpochSeverity): boolean {
  return severityRank(severity) >= WARN_RANK;
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_INSTANT =
  /\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?/g;
const CLOCK_TIME = /\b\d\d:\d\d:\d\d(?:[.,]\d+)?\b/g;
/** Unix seconds or milliseconds of 2001-2033 and a little beyond. */
const EPOCH_NUMBER = /\b1\d{9}(?:\d{3})?\b/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
/** Eight groups, or a `::` form; a clock time never has either, so `10:00:00` is not an address. */
const IPV6 =
  /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?![\w:])/gi;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const BEARER = /\b(bearer|basic)\s+[\w.~+/=-]+/gi;
/** A name that ends in a secret word (`csrftoken`, `api_key`) assigned a value, quoted or not. */
const SECRET_ASSIGNMENT =
  /(?<![\p{L}\p{N}_])([\w.-]*(?:token|key|secret|password|passwd|pwd|authorization))(["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/giu;
/** A base64url-looking run that mixes letters and digits: a token, not a word. */
const LONG_TOKEN = /(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{20,}/g;
const LONG_TOKEN_REFUSED = /(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}/g;
const HEX_RUN = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi;
const URL_RUN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi;
const URL_PARTS = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#@]*@)?([^/?#]*)([^?#]*)/i;
/**
 * A path segment that is a route word or a source file, not data: `users`, `reset-password`,
 * `v2`, `server.js:120:15`.
 */
const STATIC_SEGMENT =
  /^(?:v\d+|[a-z][a-z-]{0,23}|[A-Za-z][\w-]{0,30}\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|php)(?::\d+){0,2})$/;
/** A bare path in running text: from a `/` that starts a word to the next space or closing mark. */
const PATH_TOKEN = /(?<![\p{L}\p{N}_:/.-])\/[^\s"'<>)\]]*/gu;
const QUOTED = /"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]*'|`[^`\n]*`|\[[^\]\n]*\]/gu;
const NUMBER = /(?<![\p{L}_<])\d+(?:[.,]\d+)*/gu;
const CONTROL_OR_SPACE = /[\p{Cc}\s]+/gu;

/**
 * A path without its query and fragment, every segment that is not a route word replaced by
 * `<id>`: ids, user names with dots, slugs, random tokens. A user name that is also a short
 * lowercase word is indistinguishable from a route word and stays.
 */
function isStaticSegment(segment: string): boolean {
  return STATIC_SEGMENT.test(segment);
}

export function normalizePath(pathText: string): string {
  const [pathPart = ''] = pathText.split(/[?#]/, 1);
  return pathPart
    .split('/')
    .map((segment) => (segment === '' || isStaticSegment(segment) ? segment : '<id>'))
    .join('/');
}

/** A URL keeps its scheme, host and path words; userinfo, query, fragment and path data are the private parts. */
function stripUrlPrivateParts(url: string): string {
  const match = URL_PARTS.exec(url);
  if (!match) return '<url>';
  const [, scheme = '', host = '', pathPart = ''] = match;
  return `${scheme}${host}${normalizePath(pathPart)}`;
}

/** What `assertNoRawPersonalData` refuses, and the label that takes its place in a signature. */
const PERSONAL_DATA: readonly { kind: string; pattern: RegExp; label: string }[] = [
  { kind: 'IPv4 address', pattern: IPV4, label: '<ip>' },
  { kind: 'IPv6 address', pattern: IPV6, label: '<ip>' },
  { kind: 'e-mail address', pattern: EMAIL, label: '<email>' },
  { kind: 'long token', pattern: LONG_TOKEN_REFUSED, label: '<secret>' },
];

function scrubPersonalData(text: string): string {
  return PERSONAL_DATA.reduce(
    (scrubbed, { pattern, label }) => scrubbed.replace(pattern, label),
    text,
  );
}

/**
 * Cuts at a code point, never inside a surrogate pair, and scrubs the cut text: a cut can
 * complete a pattern the whole text did not match (`1.2.3.4x` cut after the 4 is an address),
 * so no text leaves this module in a form its own guard would refuse. A label can make the
 * result a few characters longer than `maxChars`.
 */
export function truncateText(text: string, maxChars = SIGNATURE_MAX_CHARS): string {
  const cut =
    text.length <= maxChars ? text : Array.from(text).slice(0, maxChars).join('');
  return scrubPersonalData(cut);
}

/**
 * Only the first `NORMALIZE_INPUT_CHARS` of a text are read: a signature keeps far fewer, and
 * several rules are super-linear on an adversarial line (`'1.'` repeated 50000 times), so the
 * cost of one call is bounded by this constant, not by the line.
 *
 * Rules run in this order because each one leaves the next a simpler text: URLs lose their
 * private parts before addresses are looked for inside them, secrets and long tokens go before
 * the hex rule would half-eat them, and plain numbers go last so that no earlier rule is
 * starved of its digits.
 */
export function normalizeText(text: string, maxChars = SIGNATURE_MAX_CHARS): string {
  const normalised = text
    .slice(0, NORMALIZE_INPUT_CHARS)
    .replace(URL_RUN, stripUrlPrivateParts)
    .replace(PATH_TOKEN, normalizePath)
    .replace(EMAIL, '<email>')
    .replace(BEARER, '$1 <secret>')
    .replace(SECRET_ASSIGNMENT, '$1=<secret>')
    .replace(UUID, '<uuid>')
    .replace(ISO_INSTANT, '<ts>')
    .replace(CLOCK_TIME, '<ts>')
    .replace(EPOCH_NUMBER, '<ts>')
    .replace(IPV4, '<ip>')
    .replace(IPV6, '<ip>')
    .replace(LONG_TOKEN, '<secret>')
    .replace(HEX_RUN, '<hex>')
    .replace(QUOTED, '<str>')
    .replace(NUMBER, '<n>')
    .replace(CONTROL_OR_SPACE, ' ')
    .trim();
  return truncateText(normalised, maxChars);
}

/** What a normalised route is made of: route words, `<id>` (possibly cut short), or the `-` of a target that is no path. */
const LABEL_SEGMENT = /^<[a-z]{0,8}>?$/;

function isPlainRouteSegment(segment: string): boolean {
  return (
    segment === '' ||
    segment === '-' ||
    isStaticSegment(segment) ||
    LABEL_SEGMENT.test(segment)
  );
}

export class RawPersonalDataError extends Error {
  constructor(
    readonly sourceId: string,
    readonly kind: string,
  ) {
    super(`source ${sourceId} carries a raw ${kind} pattern; the window is refused`);
    this.name = 'RawPersonalDataError';
  }
}

/** The text a source contributes to a result, which is all that can carry log content. */
function textsOfSource(source: EpochWindowResult['sources'][number]): string[] {
  return [
    ...source.signatures.map((row) => row.signature),
    ...source.serverErrors.map((row) => row.route),
    ...source.reasons.flatMap((reason) =>
      reason.detail === undefined ? [] : [reason.detail],
    ),
  ];
}

/**
 * Fail-closed output check: a result with an address, e-mail or token pattern in any text
 * derived from a log is not returned. The error names the source and the kind of pattern,
 * never the match.
 */
export function assertNoRawPersonalData(result: EpochWindowResult): void {
  for (const source of result.sources) {
    for (const text of textsOfSource(source)) {
      for (const { kind, pattern } of PERSONAL_DATA) {
        if (text.search(pattern) !== -1) throw new RawPersonalDataError(source.id, kind);
      }
    }
    for (const { route } of source.serverErrors) {
      if (!route.split('/').every(isPlainRouteSegment))
        throw new RawPersonalDataError(source.id, 'route segment');
    }
  }
}
