import type { RepositoryReleaseProject } from '../contract/project.ts';

/**
 * The install a source bench runs: the project's `commands.sourceInstall` when it declares one,
 * otherwise the production install.
 *
 * A production install may be filtered to the workspaces a node runs, and then lacks the root
 * tooling and the other workspaces a source gate checks; a project whose source gates need the
 * whole tree declares the full install for the bench, and the node stays filtered.
 */
export function sourceBenchProject<T extends RepositoryReleaseProject>(project: T): T {
  const sourceInstall = project.commands.sourceInstall;
  return sourceInstall
    ? { ...project, commands: { ...project.commands, install: sourceInstall } }
    : project;
}
