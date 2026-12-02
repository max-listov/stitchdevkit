import path from 'node:path';

/**
 * Compare two strings in UTF-16 code-unit order, matching `Array.prototype.sort()`.
 *
 * Artifact manifests, digests and canonical checks require locale-independent
 * code-unit order so paths containing mixed case, `_`, `@`, `+` and `/` sort
 * identically across every machine and match `PortableArtifactSchema`.
 */
export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Whether a path or symlink target is empty, contains NUL, or is absolute / drive-rooted. */
export function isInvalidOrAbsoluteSymlinkTarget(target: string): boolean {
  return (
    target.length === 0 ||
    target.includes('\u0000') ||
    path.isAbsolute(target) ||
    path.posix.isAbsolute(target) ||
    target.startsWith('\\') ||
    /^[A-Za-z]:/.test(target)
  );
}

/**
 * Normalize a relative artifact path to POSIX slashes without empty or `.` segments.
 *
 * Keeps `..` segments intact rather than collapsing them so callers never mistake
 * a climbing path for an in-root path.
 */
export function normalizeArtifactPosixPath(value: string): string {
  return value
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
}

/**
 * Split a relative artifact path into its non-empty, non-`.` POSIX segments,
 * returning `null` if the path is invalid, absolute, empty or climbs with `..`.
 */
export function parseArtifactPathSegments(relativePath: string): string[] | null {
  if (isInvalidOrAbsoluteSymlinkTarget(relativePath)) return null;
  const segments: string[] = [];
  for (const segment of relativePath.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments : null;
}

/**
 * Whether `value` is already a canonical relative POSIX artifact path with no
 * backslashes, empty segments (`a//b`, `a/`), `.` segments (`a/./b`, `./a`, `.`)
 * or `..` segments.
 */
export function isNormalisedArtifactRelativePath(value: string): boolean {
  if (isInvalidOrAbsoluteSymlinkTarget(value) || value.includes('\\')) return false;
  return value
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** Whether a relative path stays inside one of the declared outputs without climbing. */
export function isPathWithinDeclaredOutputs(
  relativePath: string,
  declaredOutputs: readonly string[],
): boolean {
  const pathSegments = parseArtifactPathSegments(relativePath);
  if (pathSegments === null) return false;
  const normalizedPath = pathSegments.join('/');
  return declaredOutputs.some((output) => {
    const outputSegments = parseArtifactPathSegments(output);
    if (outputSegments === null) return false;
    const normalizedOutput = outputSegments.join('/');
    return (
      normalizedPath === normalizedOutput ||
      normalizedPath.startsWith(`${normalizedOutput}/`)
    );
  });
}

/** Whether a normalized output path is strictly nested inside another declared directory output. */
export function isNestedWithinDeclaredDirectories(
  normalizedRelative: string,
  declaredDirectories: readonly string[],
): boolean {
  return declaredDirectories.some(
    (directory) => directory.length > 0 && normalizedRelative.startsWith(`${directory}/`),
  );
}
