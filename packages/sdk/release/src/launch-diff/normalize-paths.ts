import path from 'node:path';

export interface LaunchPathContext {
  readonly runtimeRoot?: string | undefined;
  readonly releaseRoot?: string | undefined;
  readonly stateRoot?: string | undefined;
}

const RELEASE_LAYOUT_PATTERN = /^\/.+?\/(?:releases\/[0-9a-f]{40}|current)(?:\/(.*))?$/u;
const STATE_LAYOUT_PATTERN = /^(?:\/.+?\/)?state\/(.+)$/u;

function cleanRelativePosix(raw: string): string {
  const normalized = path.posix.normalize(raw.replaceAll('\\', '/')).replace(/\/+$/u, '');
  if (normalized === '' || normalized === '.') return '.';
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

function stripAbsolutePrefix(candidate: string, prefix: string): string | null {
  const cleanPrefix = path.posix
    .normalize(prefix.replaceAll('\\', '/'))
    .replace(/\/+$/u, '');
  if (candidate === cleanPrefix) return '.';
  if (candidate.startsWith(`${cleanPrefix}/`)) {
    return cleanRelativePosix(candidate.slice(cleanPrefix.length + 1));
  }
  return null;
}

/**
 * Normalize a process working directory or entrypoint path so immutable release roots
 * (`<runtimeRoot>/releases/<sha>/...` or `<runtimeRoot>/current/...`) compare against
 * repository-relative paths without reporting SHA-only churn as launch drift.
 */
export function normalizeReleaseRelativePath(
  rawPath: string,
  context: LaunchPathContext = {},
): string {
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (trimmed === '' || trimmed === '.') return '.';
  const normalized = path.posix.normalize(trimmed);

  if (context.releaseRoot) {
    const stripped = stripAbsolutePrefix(normalized, context.releaseRoot);
    if (stripped !== null) return stripped;
  }

  if (context.runtimeRoot) {
    const cleanRuntime = path.posix
      .normalize(context.runtimeRoot.replaceAll('\\', '/'))
      .replace(/\/+$/u, '');
    const currentStripped = stripAbsolutePrefix(normalized, `${cleanRuntime}/current`);
    if (currentStripped !== null) return currentStripped;
    const releasesPrefix = `${cleanRuntime}/releases/`;
    if (normalized.startsWith(releasesPrefix)) {
      const rest = normalized.slice(releasesPrefix.length);
      const slash = rest.indexOf('/');
      const shaPart = slash === -1 ? rest : rest.slice(0, slash);
      if (/^[0-9a-f]{40}$/u.test(shaPart)) {
        return slash === -1 ? '.' : cleanRelativePosix(rest.slice(slash + 1));
      }
    }
  }

  const genericMatch = RELEASE_LAYOUT_PATTERN.exec(normalized);
  if (genericMatch) {
    return cleanRelativePosix(genericMatch[1] ?? '');
  }

  if (normalized.startsWith('/')) {
    return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : '/';
  }
  return cleanRelativePosix(normalized);
}

/**
 * Normalize a log file path relative to the deployment state root when it sits under
 * `<stateRoot>/...`, `<runtimeRoot>/state/...`, or `state/...`, while keeping external
 * absolute log paths intact so real path drift remains visible.
 */
export function normalizeLogPath(
  rawPath: string,
  context: LaunchPathContext = {},
): string {
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (trimmed === '') return '';
  const normalized = path.posix.normalize(trimmed);

  const stateRoot =
    context.stateRoot ??
    (context.runtimeRoot
      ? path.posix.join(context.runtimeRoot.replaceAll('\\', '/'), 'state')
      : undefined);

  if (stateRoot) {
    const stripped = stripAbsolutePrefix(normalized, stateRoot);
    if (stripped !== null && stripped !== '.') return stripped;
  }

  const genericState = STATE_LAYOUT_PATTERN.exec(normalized);
  if (genericState?.[1]) {
    return cleanRelativePosix(genericState[1]);
  }

  if (normalized.startsWith('/')) return normalized;
  return cleanRelativePosix(normalized);
}

/** Normalize an argument token only when it names a path under a release root. */
export function normalizeReleaseArgument(
  argument: string,
  context: LaunchPathContext = {},
): string {
  if (!argument.startsWith('/')) return argument;
  if (context.releaseRoot || context.runtimeRoot) {
    const normalized = normalizeReleaseRelativePath(argument, context);
    if (normalized !== argument) return normalized;
  }
  if (RELEASE_LAYOUT_PATTERN.test(argument)) {
    return normalizeReleaseRelativePath(argument, context);
  }
  return argument;
}

/** Split raw `ExecStart` argv into normalized `{ executable, args }`. */
export function normalizeArgv(
  argv: readonly string[],
  context: LaunchPathContext = {},
): { executable: string; args: string[] } | null {
  const [first, ...rest] = argv;
  if (!first || first.trim() === '') return null;
  const executable = normalizeReleaseArgument(first.trim(), context);
  const args = rest.map((token) => normalizeReleaseArgument(token, context));
  return { executable, args };
}

/** Whether an environment variable is per-release engine bookkeeping rather than static config. */
export function isEngineReleaseEnvVar(name: string): boolean {
  return name.startsWith('DEVKIT_RELEASE_');
}

/** Return a copy of `record` with keys sorted lexicographically for deterministic output. */
export function sortEnvironmentRecord(
  record: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
