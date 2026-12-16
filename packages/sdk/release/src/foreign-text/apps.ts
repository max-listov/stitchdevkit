/*
 * What an older node's `apps` CLI says on stderr when called with an option it predates.
 *
 * The CLI exits 2 with prose on stderr (for example `apps: Unknown option "--trafficSchema"`)
 * and no JSON refusal on stdout. Classifying that stderr in one place lets `node-ask` fall
 * back from an opt-in schema to v1 without matching arbitrary error messages or SSH exit 255.
 */

const UNKNOWN_OPTION_RE = /unknown (?:option|flag)\s+["']?(--[A-Za-z0-9-]+)["']?/iu;

/** Return the `--flag` name an older `apps` CLI rejected as unknown, or `null` otherwise. */
export function parseAppsUnknownOption(stderr: string): string | null {
  return UNKNOWN_OPTION_RE.exec(stderr)?.[1] ?? null;
}
