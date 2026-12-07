import { z } from 'zod';

export const SemanticVersionSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  );

const NON_NEGATIVE_INTEGER_PATTERN = /^(?:0|[1-9]\d*)$/u;

function isWildcardSegment(segment: string): boolean {
  return segment === 'x' || segment === 'X' || segment === '*';
}

/**
 * Whether `token` is a concrete SemVer version (`1.2.3`, `1.2.3-rc.1`) or a concrete partial
 * (`1`, `1.2`, `1.x`, `1.2.x`, `1.x.x`) with an explicit numeric major version.
 */
export function isConcreteSemverPartial(token: string): boolean {
  if (SemanticVersionSchema.safeParse(token).success) return true;
  const parts = token.split('.');
  if (parts.length < 1 || parts.length > 3) return false;
  const [major, minor, patch] = parts;
  if (major === undefined || !NON_NEGATIVE_INTEGER_PATTERN.test(major)) return false;
  if (parts.length === 1) return true;
  if (minor === undefined) return false;
  if (parts.length === 2) {
    return NON_NEGATIVE_INTEGER_PATTERN.test(minor) || isWildcardSegment(minor);
  }
  if (patch === undefined) return false;
  if (isWildcardSegment(minor)) return isWildcardSegment(patch);
  return NON_NEGATIVE_INTEGER_PATTERN.test(minor) && isWildcardSegment(patch);
}

/** SemVer precedence excludes build metadata. */
export function compareSemanticVersions(left: string, right: string): number {
  const parts = (value: string) => {
    const [core = '', prerelease] =
      SemanticVersionSchema.parse(value).split('+')[0]?.split(/-(.*)/s) ?? [];
    return { core: core.split('.').map(BigInt), prerelease: prerelease?.split('.') };
  };
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < 3; index++) {
    const x = a.core[index];
    const y = b.core[index];
    if (x !== undefined && y !== undefined && x !== y) return x > y ? 1 : -1;
  }
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : b.prerelease ? 1 : 0;
  for (
    let index = 0;
    index < Math.max(a.prerelease.length, b.prerelease.length);
    index++
  ) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}
