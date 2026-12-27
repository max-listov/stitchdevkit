import { readdir } from 'node:fs/promises';
import { operatorLine } from '../command-output.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  type ReleaseLayout,
} from '../layout.ts';
import { readReleaseRetentionMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { neverServed } from './cleanup/pins.ts';
import { cleanupReleases } from './cleanup.ts';

/**
 * The sealed candidates of other commits that nothing ever served.
 *
 * A release that fails before it activates keeps its candidate on purpose: the next attempt of the
 * same commit takes the prepared tree instead of laying it down again. An attempt of any other
 * commit can never take it, and it is not a rollback target either, because nothing in it ever ran.
 */
export async function unservedCandidatesOfOtherCommits(
  options: ReleaseOptions,
  layout: ReleaseLayout,
): Promise<string[]> {
  const activeSha = await getActiveReleaseSha(layout);
  const found: string[] = [];
  for (const entry of await readdir(layout.releasesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === options.sha || entry.name === activeSha)
      continue;
    /* tolerates: metadata that is absent or unreadable; such a root is an interrupted candidate or unjudged, and stays out of this list. */
    const metadata = await readReleaseRetentionMetadata(
      createReleaseLayout({ ...options, sha: entry.name }),
    ).catch(() => null);
    if (neverServed(metadata)) found.push(entry.name);
  }
  return found.sort();
}

/**
 * Gives back the space unserved candidates of other commits hold before the space is judged.
 *
 * Measured on a shared production host: a release stopped at `migrate` before its first database
 * change left a 4.9 GB candidate, its retention kept it for a retry of the same commit, and the
 * next release, of a fixed commit, was refused `release-would-not-fit` until somebody removed the
 * directory by hand. The cleanup that would have removed it runs only at the end of a release, and
 * that release never started.
 *
 * So when the space judgement would refuse `release-would-not-fit`, prepare looks for such
 * candidates and runs the same retention pass that ends every release, which keeps the serving
 * release, its rollback targets and everything a live attempt holds, then judges the space again.
 * On a host with enough room, deferred cleanup keeps its normal schedule. A refused pass does not
 * replace the space refusal; it is said, and the space is judged as it is.
 */
export async function reclaimUnservedCandidates(
  options: ReleaseOptions,
  layout: ReleaseLayout,
): Promise<number> {
  const unserved = await unservedCandidatesOfOtherCommits(options, layout);
  if (unserved.length === 0) return 0;
  operatorLine(
    `→ ${unserved.length} candidate(s) of another commit that nothing ever served hold disk ` +
      `(${unserved.map((sha) => sha.slice(0, 12)).join(', ')}): running release cleanup before judging the space`,
  );
  try {
    await cleanupReleases(options);
  } catch (error) {
    console.error(
      `! release cleanup before the space judgement was refused, and the space is judged as it is: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const left = new Set(await unservedCandidatesOfOtherCommits(options, layout));
  return unserved.filter((sha) => !left.has(sha)).length;
}
