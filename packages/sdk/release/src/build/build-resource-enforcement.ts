/**
 * The one platform on which the node can hold a build to its declared resources.
 *
 * A bound is held by a transient systemd scope inside a cgroup, and the engine reads the
 * kernel's own files back before the work starts. No other platform offers that, and a bound
 * the host cannot hold is refused, never dropped.
 */
export const BUILD_ENFORCEMENT_PLATFORM: NodeJS.Platform = 'linux';

/** What a command that asks for a resource bound is told when the host cannot give one. */
export type BuildResourceRefusal =
  | 'build-resource-enforcement-unsupported-platform'
  | 'build-resource-limits-requires-node-policy'
  | 'build-resource-class-requires-node-policy';

/**
 * Why a build command cannot run under the resources it asks for on this host, or `null`.
 *
 * The platform is judged before the node policy. A policy the node declares cannot make an
 * unsupported platform hold a bound, so naming the missing policy first sent an operator to write
 * a file that was then refused for the reason that was true all along.
 *
 * A command that asks for no bound, on a node with no policy, runs unbounded: that is what an
 * unconfigured node means. On an unsupported platform a declared policy refuses every command,
 * because every command of a node that declares one is held to its class.
 */
export function buildResourceEnforcementRefusal(input: {
  platform: NodeJS.Platform;
  /** The node declares a build resource policy. */
  nodePolicy: boolean;
  /** The command declares memory or other limits of its own. */
  limits: boolean;
  /** The command names a resource class. */
  resourceClass: boolean;
}): BuildResourceRefusal | null {
  if (input.platform !== BUILD_ENFORCEMENT_PLATFORM) {
    return input.nodePolicy || input.limits || input.resourceClass
      ? 'build-resource-enforcement-unsupported-platform'
      : null;
  }
  if (input.nodePolicy) return null;
  if (input.limits) return 'build-resource-limits-requires-node-policy';
  if (input.resourceClass) return 'build-resource-class-requires-node-policy';
  return null;
}
