import path from 'node:path';
import { canonicalRepositoryPath } from '../system/repository-path.ts';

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
        !input.runtimeInputs?.some((pattern) => new Bun.Glob(pattern).match(pathname)) &&
        (directory === '.'
          ? pathname === entrypoint
          : pathname === directory || pathname.startsWith(`${directory}/`)),
    )
    .sort();
}
