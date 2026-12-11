import path from 'node:path';

function pathDepth(directory: string): number {
  return directory.split(path.sep).filter(Boolean).length;
}

/**
 * Order installation roots deepest-first so nested standalone boundaries update their own
 * lockfiles before an enclosing root runs lifecycle hooks (such as `prepare`) that verify
 * nested boundaries with `--frozen-lockfile`.
 */
export function orderInstallRootsDeepestFirst(roots: Iterable<string>): string[] {
  const unique = [...new Set([...roots].map((root) => path.resolve(root)))];
  return unique.sort((left, right) => {
    const depthDiff = pathDepth(right) - pathDepth(left);
    return depthDiff !== 0 ? depthDiff : left.localeCompare(right);
  });
}
