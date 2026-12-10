import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { isGitSha } from '../../../../src/wire-primitives.ts';
import { readRetainedRelease } from '../../runtime/generation-read.ts';
import type { ReleasesSectionDataWriter } from './section-contracts.ts';

type RetainedGenerationWriter =
  ReleasesSectionDataWriter['deployments'][number]['retained'][number];

/**
 * Inspects `<runtimeRoot>/releases/<sha>` directories for retained release generations, reading
 * `.release.json` metadata when present and marking the currently active release SHA.
 */
export async function readDeploymentRetainedGenerations(input: {
  runtimeRoot: string;
  activeReleaseSha: string | null;
  productReleaseBySha?: ReadonlyMap<string, string>;
}): Promise<RetainedGenerationWriter[]> {
  const releasesDir = path.join(input.runtimeRoot, 'releases');
  let names: string[];
  try {
    const dirStat = await lstat(releasesDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return [];
    names = await readdir(releasesDir);
  } catch (error) {
    // tolerates: absent or unreadable releases directory reports an empty retained list for that deployment.
    if (isMissing(error)) return [];
    return [];
  }
  const shas = names.filter((name) => isGitSha(name)).sort();
  const entries = await Promise.all(
    shas.map(async (sha): Promise<RetainedGenerationWriter | null> => {
      const releaseRoot = path.join(releasesDir, sha);
      let recordedAt: string | null = null;
      try {
        const entryStat = await lstat(releaseRoot);
        if (!entryStat.isDirectory() || entryStat.isSymbolicLink()) return null;
        recordedAt = entryStat.mtime.toISOString();
      } catch {
        // tolerates: disappearing release directory during concurrent cleanup is skipped.
        return null;
      }
      let manifestPresent = false;
      try {
        const retained = await readRetainedRelease(releaseRoot);
        manifestPresent = retained !== null;
      } catch {
        // tolerates: unreadable or partial .release.json marks manifestPresent false without dropping the retained directory.
        manifestPresent = false;
      }
      return {
        releaseSha: sha,
        productRelease: input.productReleaseBySha?.get(sha) ?? null,
        recordedAt,
        active: input.activeReleaseSha === sha,
        manifestPresent,
      };
    }),
  );
  return entries
    .filter((entry): entry is RetainedGenerationWriter => entry !== null)
    .sort((left, right) => {
      if (left.active !== right.active) return left.active ? -1 : 1;
      const rightTime = right.recordedAt ?? '';
      const leftTime = left.recordedAt ?? '';
      if (rightTime !== leftTime) return rightTime.localeCompare(leftTime);
      return left.releaseSha.localeCompare(right.releaseSha);
    });
}
