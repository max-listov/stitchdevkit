import path from 'node:path';
import { readNodeSettings } from '../../../node/settings/node-settings.ts';
import type { ReleaseOptions } from '../../options-schema.ts';

/** The retention a project declares, as far as the generation count goes. */
interface DeclaredRetention {
  retainedReleases: number;
  retention?: { rollbackGenerations: number } | undefined;
}

/**
 * How many generations a project asks to keep: its declared number, raised to the serving release
 * and the rollback targets of its retention policy when it declares one.
 */
export function declaredGenerations(project: DeclaredRetention): number {
  return project.retention
    ? Math.max(project.retainedReleases, 1 + project.retention.rollbackGenerations)
    : project.retainedReleases;
}

/** How many generations stand: the smaller of what the project asks and what its node holds. */
export function allowedGenerations(
  project: DeclaredRetention,
  nodeCeiling: number | null,
): number {
  const declared = declaredGenerations(project);
  return nodeCeiling === null ? declared : Math.min(declared, nodeCeiling);
}

/**
 * The ceiling this node puts on every project's retained generations (the setting `kept-releases`),
 * or null when the node sets none or the run names no node. A value that cannot be read stops the
 * pass, because a retention that guessed the ceiling would keep what the node said not to.
 */
export function readNodeGenerationCeiling(
  options: Pick<ReleaseOptions, 'nodeProfileFile'>,
): number | null {
  if (!options.nodeProfileFile) return null;
  return (
    readNodeSettings(
      path.dirname(options.nodeProfileFile),
      (settings) => settings['kept-releases'],
    ) ?? null
  );
}

/**
 * The releases this node's ceiling took out of a pass: the ones the declaration alone would have kept.
 *
 * What stands beyond the pins is the window, filled newest first with releases that can serve again, so
 * the room the ceiling closed is the declared number less what is kept. The newest removed generations
 * that could have served fill that room; a release nothing ever served, one no rollback reaches, an
 * interrupted candidate, or one the window had no room for under the declaration either, goes for
 * another reason and is not the ceiling's.
 */
export function releasesTakenByNodeCeiling(input: {
  declared: number;
  kept: number;
  /** The releases removed in this pass that the window could have counted, with their age. */
  removed: readonly { sha: string; createdAt: string }[];
}): string[] {
  const room = Math.max(0, input.declared - input.kept);
  return input.removed
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, room)
    .map((release) => release.sha);
}
