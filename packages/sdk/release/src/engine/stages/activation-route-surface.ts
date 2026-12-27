import { isMissing } from '../../../../src/fs-presence.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import {
  createDefaultNginxFragmentDriver,
  type NginxFragmentDriver,
} from '../../node/route/driver.ts';
import { type NodeRouteOwnership, nodeRouteOwnership } from '../../node/route/plan.ts';

/** The configuration nginx prints on the node whose profile this process reads. */
export async function installedEffectiveConfig(): ReturnType<
  NginxFragmentDriver['effectiveConfig']
> {
  return (await installedRouteSurface()).driver.effectiveConfig();
}

/**
 * What this node owns of the nginx tree, and what it runs nginx with.
 *
 * Both come from the profile, because both are the node's to state. A node with
 * no profile owns no part of the tree, which is a complete answer rather than a
 * silent skip: a node cannot install into a tree it was never given.
 */
export async function installedRouteSurface(profileFile?: string): Promise<{
  ownership: NodeRouteOwnership;
  driver: NginxFragmentDriver;
  stateRoot: string | null;
}> {
  /* No profile file is a node that owns no part of the tree; a profile that cannot be read is not that. */
  const profile = await readHostAppsProfile(profileFile ? { profileFile } : {}).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return {
    ownership: profile
      ? nodeRouteOwnership(profile)
      : { includeRoot: null, exposureAddresses: {} },
    driver: createDefaultNginxFragmentDriver(profile?.routes?.executable),
    /*
     * The reload lock belongs to the same node as the tree being reloaded.
     *
     * Ownership and the executable were read from the profile and the lock was
     * not: it fell straight through to the machine's installed path. A node
     * staged under a root — which is the whole reason a profile can be named at
     * all — therefore owned one tree and serialized against another node's
     * lock, and an unprivileged run failed on a directory it had no business
     * touching. The state root is the profile's when there is a profile.
     */
    stateRoot: profile?.stateRoot ?? null,
  };
}
