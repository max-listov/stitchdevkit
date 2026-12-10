/*
 * What the GitHub CLI says when the API answers with an error status or a transport failure.
 *
 * `gh` renders an HTTP failure as `HTTP <status>: <message> (<url>)` or `gh: <message>
 * (HTTP <status>)` on stderr and exits 1; the status is the only machine fact in it. Callers
 * ask for the status and decide from the number: `404` is "there is no such object", the
 * statuses in `TRANSIENT_GH_STATUSES` are a provider hiccup worth another attempt, every
 * other HTTP status is final. When `gh` fails before receiving an HTTP response (`status === null`),
 * Go's `net/http` / `net` / `crypto/tls` layer prints a transport error (such as `dial tcp ...:
 * i/o timeout`, `TLS handshake timeout`, `connection reset by peer`, or `unexpected EOF`), which
 * `isTransientGhTransportError` separates from permanent auth, CLI, or certificate failures.
 * This is the only place that reads that text.
 */

/** Statuses a provider returns for a request that may succeed when repeated. */
export const TRANSIENT_GH_STATUSES: ReadonlySet<number> = new Set([
  429, 500, 502, 503, 504,
]);

/** The HTTP status `gh` reports in `text`, or `null` when it names none. */
export function parseGhHttpStatus(text: string): number | null {
  const status = /\bHTTP (\d{3})\b/.exec(text)?.[1];
  return status === undefined ? null : Number(status);
}

const PERMANENT_GH_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bgh auth login\b/i,
  /\bnot logged into any github hosts\b/i,
  /\b(?:unknown command|unknown flag|invalid argument)\b/i,
  /\bx509:/i,
  /\btls:\s+failed to verify certificate\b/i,
  /*
   * A name that does not resolve. `gh` prints any DNS failure as `error connecting to <host>` alone,
   * and adds the resolver's answer (`lookup <host> on <resolver>: no such host`) only under
   * `GH_DEBUG`; when it is there, a name that does not exist is not asked again.
   */
  /\bno such host\b/i,
];

const TRANSIENT_GH_TRANSPORT_PATTERNS: readonly RegExp[] = [
  /\bi\/o timeout\b/i,
  /\bTLS handshake timeout\b/i,
  /\bClient\.Timeout exceeded\b/,
  /\bnet\/http:\s+request canceled\b/i,
  /\b(?:Get|Head|Post|Put|Patch|Delete)\s+"https?:\/\/[^"]+":[^\n]*\bcontext deadline exceeded\b/,
  /\bconnection timed out\b/i,
  /\bconnection reset by peer\b/i,
  /\bbroken pipe\b/i,
  /\buse of closed network connection\b/i,
  /\bserver closed idle connection\b/i,
  /\bunexpected EOF\b/,
  /(?:(?:Get|Head|Post|Put|Patch|Delete)\s+"https?:\/\/[^"]+":\s*|(?:read|write|dial)\s+tcp\b[^:\n]*:\s*|http2:\s*|tls:\s*)EOF(?:\s*$|[)\],;\n])/,
  /\bhttp2:\s*(?:client connection lost|server sent GOAWAY|transport: connection error)\b/i,
  /\bstream error:\s*stream ID \d+;\s*(?:INTERNAL_ERROR|REFUSED_STREAM)\b/i,
  /\bdial\s+tcp\b[^\n]*(?:i\/o timeout|connection refused|network is unreachable|no route to host|host is unreachable|temporary failure in name resolution|server misbehaving|try again|connection reset by peer)/i,
  /\btemporary failure in name resolution\b/i,
  /\bserver misbehaving\b/i,
  /\berror connecting to\b/i,
];

/**
 * Whether a status-less `gh` failure (`parseGhHttpStatus(text) === null`) describes a retryable
 * network/transport interruption rather than a permanent auth, CLI, TLS certificate, or HTTP error.
 */
export function isTransientGhTransportError(text: string): boolean {
  if (text.trim() === '') return false;
  if (parseGhHttpStatus(text) !== null) return false;
  if (PERMANENT_GH_FAILURE_PATTERNS.some((pattern) => pattern.test(text))) return false;
  return TRANSIENT_GH_TRANSPORT_PATTERNS.some((pattern) => pattern.test(text));
}

/** Whether a non-zero `gh api` response is a transient HTTP or transport failure worth retrying. */
export function isRetryableGhFailure(text: string): boolean {
  const status = parseGhHttpStatus(text);
  if (status !== null) return TRANSIENT_GH_STATUSES.has(status);
  return isTransientGhTransportError(text);
}
