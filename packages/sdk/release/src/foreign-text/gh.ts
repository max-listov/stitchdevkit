/*
 * What the GitHub CLI says when the API answers with an error status.
 *
 * `gh` renders an HTTP failure as `HTTP <status>: <message> (<url>)` or `gh: <message>
 * (HTTP <status>)` on stderr and exits 1; the status is the only machine fact in it. Callers
 * ask for the status and decide from the number: `404` is "there is no such object", the
 * statuses in `TRANSIENT_GH_STATUSES` are a provider hiccup worth another attempt, every
 * other failure is final. This is the only place that reads that text.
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
