/**
 * Whether a repository path matches one of a project's release path patterns: component inputs,
 * outputs and the paths it declared outside every shipped byte. One matcher for all of them, so a
 * pattern means the same thing to the plan, to the impact of a commit and to the release tree.
 */
export function matchesReleasePath(
  pathname: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => new Bun.Glob(pattern).match(pathname));
}
