/** True when a declared release target identifier names a Linux platform (`linux` or `linux-*`). */
function isLinuxTarget(target: string): boolean {
  return /^linux(?:$|[-_])/i.test(target);
}

/**
 * Whether a release target list requires Darwin `.node` native addons.
 *
 * Fails closed (`true`) when no targets are declared or when any target is not strictly Linux
 * (including `darwin-arm64`, `darwin-x64`, or unqualified custom target names).
 */
export function targetsRequireDarwinNative(
  targets: readonly string[] | undefined,
): boolean {
  if (targets === undefined || targets.length === 0) return true;
  return !targets.every(isLinuxTarget);
}
