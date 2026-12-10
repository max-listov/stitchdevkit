import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import type { NodeRouteFragment } from '../node/route/schema.ts';
import type { TrafficSwitchClient } from '../traffic-switch/client.ts';
import type { SwitchRole } from './systemd-switch-roles.ts';

/** The routes the node installed into its front proxy: what nginx sends each route to. */
export type InstalledNodeRoutes = (
  nodeProfileFile: string | undefined,
) => Promise<readonly Pick<NodeRouteFragment, 'identity' | 'routeId' | 'upstream'>[]>;

/**
 * The node's route registry under `targetRoot` (the machine's `/` by default): the state root the
 * profile names, or the node's own, which is where the route installer writes
 * (`installActivationRoutes`).
 */
export function installedRoutesUnder(
  root: { targetRoot?: string } = {},
): InstalledNodeRoutes {
  return async (nodeProfileFile) => {
    const surface = await installedRouteSurface(nodeProfileFile);
    const stateRoot = surface.stateRoot ?? hostAppsPlatformPaths(root).stateRoot;
    return (await readNodeRouteRegistry(stateRoot)).routes;
  };
}

/** The route registry of the node the release runs on. */
export const installedNodeRoutes: InstalledNodeRoutes = installedRoutesUnder();

/**
 * Which routes of the deployment the front proxy sends through the switch listening on `listen`: the
 * route the node installed names the switch's address as its upstream. This is the fact a
 * zero-downtime release needs and `explain` reports; the switch holding a service is not it, since
 * `routeUpstreams` settles the services in the switch before the route installer moves nginx, and
 * an install that failed leaves them held while nginx still goes straight to the processes.
 */
export async function routesThroughSwitch(input: {
  identity: ReleaseObservationIdentity | null;
  listen: string;
  installed: InstalledNodeRoutes;
  nodeProfileFile?: string | undefined;
}): Promise<ReadonlySet<string>> {
  if (input.identity === null) return new Set();
  const key = canonicalJson(input.identity);
  const origin = new URL(`http://${input.listen}`).origin;
  return new Set(
    (await input.installed(input.nodeProfileFile))
      .filter(
        (fragment) =>
          canonicalJson(fragment.identity) === key &&
          new URL(fragment.upstream).origin === origin,
      )
      .map((fragment) => fragment.routeId),
  );
}

/**
 * A zero-downtime release moves traffic the front proxy already sends through the switch. A route
 * still sent straight to its process goes there while that process stops, so the release that
 * first puts the route behind the switch is a disruptive one: it points the front proxy at the
 * switch once its processes run (`routeUpstreams`).
 */
export async function assertRoutedThroughSwitch(input: {
  client: TrafficSwitchClient;
  roles: readonly SwitchRole[];
  process: ReleaseProcessContext;
  installed: InstalledNodeRoutes;
}): Promise<void> {
  if (input.roles.length === 0) return;
  const { listen } = await input.client.status();
  const through = await routesThroughSwitch({
    identity: resolveReleaseObservationIdentity(input.process.project),
    listen,
    installed: input.installed,
    nodeProfileFile: input.process.nodeProfileFile,
  });
  const missing = input.roles.filter((role) => !through.has(role.routeId));
  if (missing.length > 0)
    throw new Error(
      `traffic-switch-routes-not-behind-switch: the front proxy does not yet send ${missing.map((role) => role.routeId).join(', ')} through the switch at ${listen}; release once with processActivation.targetBindingStrategy 'disruptive', which puts the routes behind it, then release without interruption`,
    );
}
