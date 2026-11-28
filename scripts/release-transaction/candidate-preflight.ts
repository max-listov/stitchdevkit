import { releaseDisciplineRefusal } from '../release-discipline.ts';
import { refuseStaleCandidate } from './candidate-identity.ts';

/**
 * Everything the sealed candidate must satisfy before the transaction creates a
 * workspace: it declares the version it carries, it is the commit that is
 * checked out (or, for a run that stops after the gates, the candidate prepared
 * on top of it), and the commits of the release up to the candidate meet the
 * repository's commit discipline.
 */
export async function assertCandidateFit(
  profile: { candidateSha: string; version: string; repositoryRoot: string },
  run: (argv: string[]) => Promise<string>,
  options: { gatesOnly?: boolean } = {},
): Promise<void> {
  const versionAtSha = JSON.parse(
    await run(['git', 'show', `${profile.candidateSha}:package.json`]),
  ).version;
  if (versionAtSha !== profile.version) {
    throw new Error('Candidate version disagrees with owner profile');
  }
  await refuseStaleCandidate(profile, run, options);
  const refusal = await releaseDisciplineRefusal(
    profile.repositoryRoot,
    profile.version,
    profile.candidateSha,
  );
  if (refusal) throw new Error(refusal);
}
