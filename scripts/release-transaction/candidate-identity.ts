import { PREPARED_CANDIDATE_REF } from '../release-candidate.ts';

async function isPreparedChildOfHead(
  candidateSha: string,
  head: string,
  run: (argv: string[]) => Promise<string>,
): Promise<boolean> {
  const pinned = (
    await run(['git', 'for-each-ref', '--format=%(objectname)', PREPARED_CANDIDATE_REF])
  ).trim();
  if (pinned !== candidateSha) return false;
  const parents = (
    await run(['git', 'show', '--no-patch', '--format=%P', candidateSha])
  ).trim();
  return parents === head;
}

/**
 * Refuse a profile sealed at something other than what is checked out.
 *
 * The version check above compares the sealed version against the version *at
 * the sealed commit*, so a profile left over from the previous release agrees
 * with itself perfectly. Running with one is silent and looks like success: the
 * transaction for that version is already `release-verified`, so it replays the
 * old receipt and exits zero. An operator who bumped the version, ran the
 * gates and published sees a signed receipt scroll past and has published
 * nothing — the channel is where it was. That happened here, and what caught it
 * was reading the profile by hand afterwards, which is not a check.
 *
 * In a correct run the two are equal by construction: the profile is sealed on
 * the exact clean commit, and nothing moves between sealing and publishing. So
 * a difference means one of two things, and both want a person: the profile was
 * not resealed, or the checkout moved after it was. The refusal names both
 * sides so the answer is in the message rather than in a later investigation.
 */
export async function refuseStaleCandidate(
  profile: { candidateSha: string; version: string },
  run: (argv: string[]) => Promise<string>,
  options: { gatesOnly?: boolean } = {},
): Promise<void> {
  const head = (await run(['git', 'rev-parse', 'HEAD'])).trim();
  if (head === profile.candidateSha) return;
  /*
   * Gating stops before anything is tagged, so it may run on the candidate prepared from the
   * uncommitted tree: the pinned commit whose parent is HEAD. A profile left from an earlier
   * release names an ancestor of HEAD, never its child, so this does not admit it.
   */
  if (options.gatesOnly && (await isPreparedChildOfHead(profile.candidateSha, head, run)))
    return;
  throw new Error(
    `Sealed candidate is not what is checked out: the profile names ${profile.candidateSha.slice(0, 12)} for ${profile.version} and HEAD is ${head.slice(0, 12)}. Reseal the owner profile on this commit, or check out the one it names — a profile left from the previous release agrees with itself and would replay that release's receipt without publishing anything.`,
  );
}
