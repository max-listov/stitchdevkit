import path from 'node:path';
import { canonicalRepositoryPath } from '../system/canonical-repository-path.ts';
import { matchesReleasePath } from './release-path-pattern.ts';

export function classifyReleaseControlPlanePaths(input: {
  projectRoot: string;
  runnerEntrypoint: string;
  changedPaths: string[];
  runtimeInputs?: readonly string[];
}): string[] {
  const entrypoint = canonicalRepositoryPath(
    path.relative(input.projectRoot, input.runnerEntrypoint).replaceAll('\\', '/'),
  );
  const directory = path.posix.dirname(entrypoint);
  return [...new Set(input.changedPaths.map(canonicalRepositoryPath))]
    .filter(
      (pathname) =>
        !matchesReleasePath(pathname, input.runtimeInputs ?? []) &&
        (directory === '.'
          ? pathname === entrypoint
          : pathname === directory || pathname.startsWith(`${directory}/`)),
    )
    .sort();
}
