import { describeMachineProjects } from '../../../quality/src/project/machine.ts';
import type { MachineProjects } from '../../../quality/src/project/schema.ts';
import { readNodeReleases } from './read.ts';

/** How many projects are read at once: each is several calls of Git. */
export const PROJECTS_READ_AT_ONCE = 4;

/** The checkouts packages were published from. */
async function publishedFrom(history: string): Promise<string[]> {
  const { releases } = await readNodeReleases(
    { kind: 'publication', outcomes: ['verified'], limit: 50 },
    history,
  );
  return [...new Set(releases.flatMap(({ cwd }) => (cwd ? [cwd] : [])))];
}

/**
 * The projects of this machine, as `devkit projects` finds them. On a machine that does not name their folder it is
 * found from the directories that are given, and then from those packages were published from.
 */
export async function projectsOfHistory(
  history: string,
  near: readonly string[] = [],
): Promise<MachineProjects> {
  return await describeMachineProjects({
    near: [...near, ...(await publishedFrom(history))],
  });
}
