import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  orNullWhenAbsent,
  readDirentsOrEmpty,
  readlinkOrNull,
} from '../../../src/fs-presence.ts';
import { type GenerationInUse, generationInUse } from './generation-in-use.ts';

/**
 * How many compiled node surfaces a node keeps.
 *
 * Three rather than two, so a node that finds the active generation broken has
 * somewhere to fall back to *and* somewhere to fall back from. Beyond that a
 * generation is history, and history that costs a gigabyte apiece is not free:
 * a production node reached twenty of them and 14 GB while its disk stood at
 * 98%, because the installer compiled a new one every time and had no line
 * anywhere that removed one.
 */
export const DEFAULT_RETAINED_NODE_SURFACES = 3;

export const RetainedNodeSurfacesSchema = z.number().int().min(2).max(50);

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Newest first, by version rather than by name or by modification time. */
function bySemver(left: string, right: string): number {
  const [leftMatch, rightMatch] = [VERSION.exec(left), VERSION.exec(right)];
  if (!leftMatch || !rightMatch) return left < right ? 1 : -1;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(rightMatch[index]) - Number(leftMatch[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

export interface ReclaimedNodeSurface {
  version: string;
  bytes: number;
}

async function directoryBytes(root: string): Promise<number> {
  const entries = await readDirentsOrEmpty(root);
  let total = 0;
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(target);
    else {
      const info = await orNullWhenAbsent(() => stat(target));
      if (info?.isFile()) total += info.size;
    }
  }
  return total;
}

/** The generation `current` points at, whatever its name says. */
async function activeVersion(libraryRoot: string): Promise<string | null> {
  const target = await readlinkOrNull(path.join(libraryRoot, 'current'));
  if (target === null) return null;
  return path.basename(
    path.resolve(path.dirname(path.join(libraryRoot, 'current')), target),
  );
}

/**
 * Bring the library down to the declared number of generations.
 *
 * Called after the symlinks have been switched and never before: a reclaim that
 * runs first would cost the node its rollback to buy room for an install that
 * may still fail. The active generation is protected by name rather than by
 * having sorted to the top, because `current` is the truth about what is
 * running and a version string is only a guess at it.
 *
 * Anything that is not a version directory is left alone — a library root is
 * somebody's filesystem, and an installer that tidies beyond its own naming is
 * an installer nobody can predict.
 */
export async function reclaimNodeSurfaces(input: {
  libraryRoot: string;
  retain?: number;
  inUse?: GenerationInUse;
}): Promise<ReclaimedNodeSurface[]> {
  const retain = RetainedNodeSurfacesSchema.parse(
    input.retain ?? DEFAULT_RETAINED_NODE_SURFACES,
  );
  const entries = await readDirentsOrEmpty(input.libraryRoot);
  const versions = entries
    .filter((entry) => entry.isDirectory() && VERSION.test(entry.name))
    .map((entry) => entry.name)
    .sort(bySemver);
  const active = await activeVersion(input.libraryRoot);
  const kept = new Set<string>();
  if (active !== null && versions.includes(active)) kept.add(active);
  for (const version of versions) {
    if (kept.size >= retain) break;
    kept.add(version);
  }
  const reclaimed: ReclaimedNodeSurface[] = [];
  for (const version of versions) {
    if (kept.has(version)) continue;
    const target = path.join(input.libraryRoot, version);
    const used = await (input.inUse ?? generationInUse)(target);
    if (used !== null) {
      console.error(`→ node surface ${version} is kept: ${used}`);
      continue;
    }
    const bytes = await directoryBytes(target);
    try {
      await rm(target, { recursive: true, force: true });
    } catch (error) {
      console.error(`Node surface ${version} could not be reclaimed: ${error}`);
      continue;
    }
    reclaimed.push({ version, bytes });
  }
  return reclaimed;
}

/** What an operator is told about the generations this install gave back. */
export function describeReclaimedNodeSurfaces(
  reclaimed: readonly ReclaimedNodeSurface[],
): string | null {
  if (reclaimed.length === 0) return null;
  const bytes = reclaimed.reduce((total, one) => total + one.bytes, 0);
  return `✓ reclaimed ${reclaimed.length} node surface generation${
    reclaimed.length === 1 ? '' : 's'
  } (${Math.round(bytes / 1_048_576)} MB): ${reclaimed.map((one) => one.version).join(', ')}`;
}
