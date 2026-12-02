#!/usr/bin/env bun
import type { ReleaseOwnerProfile } from './release-transaction/contract.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';
import { reclaimFinishedScratch } from './release-transaction/scratch-reclaim.ts';

/**
 * The release that just ended gives its own scratch back, before `status` reads the disk.
 *
 * The sweep that runs when a transaction starts skips the version it is running, and the next
 * release does the sweep of this one — so a finished release held its clone and its gate home
 * (a gigabyte) until the next release began, and `status` read the disk with that gigabyte still
 * on it. By this stage the transaction is `release-verified` and mirrored; what is kept is its
 * evidence (journal, state, bounded logs, receipt and `mirror.json`), while the workspace clone,
 * gate home and verification read-backs are reclaimed.
 */
export async function reclaimFinishedRelease(
  profile: Pick<ReleaseOwnerProfile, 'stateRoot' | 'mirror'>,
): Promise<string[]> {
  return await reclaimFinishedScratch({
    stateRoot: profile.stateRoot,
    /* Nothing is "current" any more: the release this command ran has ended. */
    version: '',
    mirror: profile.mirror,
  });
}

if (import.meta.main) {
  const reclaimed = await reclaimFinishedRelease(await readOwnerProfile());
  console.log(
    `→ reclaimed ${reclaimed.length} scratch director(ies) of finished releases${reclaimed.length > 0 ? `: ${reclaimed.join(', ')}` : ''}`,
  );
}
