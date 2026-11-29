/*
 * What the npm CLI prints on stderr when `npm install` cannot resolve a requested version.
 *
 * After an OIDC publish, different CDN edge points-of-presence can lag behind the packument
 * check for a few seconds and answer `npm install <name>@<version>` with `ETARGET`. This
 * module is the single parser for that foreign CLI text: it extracts the exact target
 * specifier reported by `npm` and matches it strictly against the requested release subjects
 * so a foreign dependency `ETARGET` (or any other npm error) is never retried.
 */

export type NpmInstallFailureKind = 'subject-etarget' | 'foreign-etarget' | 'other';

export interface NpmInstallFailureClassification {
  readonly kind: NpmInstallFailureKind;
  readonly targetSpec: string | null;
}

const ETARGET_CODE_PATTERN = /\b(?:npm\s+(?:error|ERR!)\s+)?code\s+ETARGET\b/;
const NOTARGET_SPEC_PATTERN = /\bnotarget\s+No matching version found for\s+([^\s]+)\.?/i;

function normalizeReportedSpec(raw: string): string {
  return raw.replace(/\.+$/, '');
}

/**
 * Classify `npm install` stderr output against the exact set of requested `name@version`
 * subjects. Only an `ETARGET` whose reported target specifier is an exact member of
 * `expectedSubjects` is classified as `subject-etarget`.
 */
export function parseNpmInstallFailure(
  text: string,
  expectedSubjects: readonly string[],
): NpmInstallFailureClassification {
  if (!ETARGET_CODE_PATTERN.test(text)) {
    return { kind: 'other', targetSpec: null };
  }
  const match = NOTARGET_SPEC_PATTERN.exec(text);
  const rawSpec = match?.[1];
  if (!rawSpec) {
    return { kind: 'other', targetSpec: null };
  }
  const targetSpec = normalizeReportedSpec(rawSpec);
  const expected = new Set(expectedSubjects);
  return {
    kind: expected.has(targetSpec) ? 'subject-etarget' : 'foreign-etarget',
    targetSpec,
  };
}

/** Format the tail of npm stdout/stderr for operator diagnostics without leaking unbounded output. */
export function formatNpmCommandOutput(
  stdout: string,
  stderr: string,
  maxChars = 600,
): string {
  const combined = [stderr.trim(), stdout.trim()]
    .filter((part) => part.length > 0)
    .join('\n');
  if (combined.length === 0) return 'no output';
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}
