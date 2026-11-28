import { isMissing } from '../../../src/fs-presence.ts';
import { recordEngineEvidence } from '../engine/stage-log.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { buildExecution } from './build-resource-context.ts';
import { readBuildResourcePolicy } from './build-resource-policy.ts';
import { describeBuildResourcePolicy } from './build-resource-said.ts';

/**
 * A local check builds in the node's own build frame when the node declares one and this process
 * can open it (root on Linux), so it proves the build under the bounds the release will meet;
 * otherwise it runs as it did, under the local admission, which says it bounds nothing.
 */
export async function withLocalBuildFrame<T>(
  signal: AbortSignal | undefined,
  action: () => Promise<T>,
): Promise<T> {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) return action();
  const policy = await readBuildResourcePolicy(await resolveHostAppsProfileFile({}));
  if (!policy) return action();
  return withBuildResources(
    { signal, assertNotCancelled: async () => signal?.throwIfAborted() },
    action,
  );
}

export async function withBuildResources<T>(
  input: {
    profileFile?: string;
    assertNotCancelled: () => Promise<void>;
    signal?: AbortSignal;
  },
  action: () => Promise<T>,
): Promise<T> {
  let profile: HostAppsProfile | undefined;
  try {
    profile = await readHostAppsProfile(input);
  } catch (error) {
    if (input.profileFile || !isMissing(error)) throw error;
  }
  /*
   * The policy is read from beside the profile, never from within it: a node
   * declaring build admission must stay readable to consumer engines that
   * predate the feature, and the profile is parsed strictly by all of them.
   */
  const policy = await readBuildResourcePolicy(await resolveHostAppsProfileFile(input));
  recordEngineEvidence(
    JSON.stringify({ buildResources: policy ? 'declared' : 'not-configured' }),
    describeBuildResourcePolicy(policy !== null),
  );
  return buildExecution.run(
    {
      policy,
      stateRoot: profile?.stateRoot ?? '',
      assertNotCancelled: input.assertNotCancelled,
      signal: input.signal,
    },
    action,
  );
}
