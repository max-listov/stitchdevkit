import { CodedError } from '../../../src/coded-error.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { MainRelease } from '../release-history/copy.ts';
import { followDeploymentReleases } from '../release-history/follow.ts';
import { readNodeRelease, releaseHistoryRoot } from '../release-history/read.ts';
import { releaseTarget } from '../release-history/store.ts';
import { knownNamesOfThisNode } from '../release-history/transfer.ts';

/**
 * The node's half of `apps deployment-release`: the record of one release in the history of this node. The
 * journal of the deployment is read to its end first, so a release that has just ended is answered as ended.
 */
export async function readDeploymentRelease(input: {
  identity: ReleaseObservationIdentity;
  invocationId: string;
  deploymentRoot: string;
}): Promise<MainRelease> {
  const root = releaseHistoryRoot();
  let unfollowed: unknown = null;
  try {
    await followDeploymentReleases(root, {
      identity: input.identity,
      runtimeRoot: input.deploymentRoot,
    });
  } catch (error) {
    unfollowed = error;
  }
  const [names, releases] = await Promise.all([
    knownNamesOfThisNode(),
    readNodeRelease(input.invocationId, root),
  ]);
  const target = releaseTarget(input.identity);
  const release = releases.find(
    (one) => one.node === null && releaseTarget(one.identity) === target,
  );
  /* "It has none" is said only by a history that was brought up to now. */
  if (release === undefined && unfollowed !== null)
    throw new CodedError(
      'release-history-not-followed',
      `release-history-not-followed: ${unfollowed instanceof Error ? unfollowed.message : String(unfollowed)}`,
      { cause: unfollowed },
    );
  if (release === undefined) return { nodeId: names[0] ?? null, release: null };
  const { node: _node, transferred: _transferred, copy: _copy, ...record } = release;
  return { nodeId: names[0] ?? null, release: record };
}
