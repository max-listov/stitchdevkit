import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import type { NodeRouteDomainPolicy } from '../node/route/domain-policy.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import { routeWriterOf } from '../node/route/routes-read.ts';
import type { NodeRouteFragment } from '../node/route/schema.ts';
import type { TrafficSwitchClient } from '../traffic-switch/client.ts';
import {
  type EffectiveNginxReader,
  memoizedEffectiveNginx,
  type ProjectOwnedSwitchRoute,
  projectOwnedRoutesThroughSwitch,
  safeEffectiveNginx,
} from '../traffic-switch/node-nginx-routes.ts';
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
function installedRoutesUnder(root: { targetRoot?: string } = {}): InstalledNodeRoutes {
  return async (nodeProfileFile) => {
    const surface = await installedRouteSurface(nodeProfileFile);
    const stateRoot = surface.stateRoot ?? hostAppsPlatformPaths(root).stateRoot;
    return (await readNodeRouteRegistry(stateRoot)).routes;
  };
}

/** The route registry of the node the release runs on. */
export const installedNodeRoutes: InstalledNodeRoutes = installedRoutesUnder();

/**
 * Which routes of the deployment the front proxy sends through the switch listening on `listen`.
 * The node's route registry (`routes.json`) is authoritative for every route present in it. For
 * ungranted, project-owned routes absent from the registry, the effective nginx configuration is
 * inspected fail-closed only when `effectiveNginx` and declared `routes` are supplied.
 */
export async function routesThroughSwitch(input: {
  identity: ReleaseObservationIdentity | null;
  listen: string;
  installed: InstalledNodeRoutes;
  nodeProfileFile?: string | undefined;
  routes?: readonly ProjectOwnedSwitchRoute[];
  includeRoot?: string | null;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  effectiveNginx?: EffectiveNginxReader;
}): Promise<ReadonlySet<string>> {
  if (input.identity === null) return new Set();
  const key = canonicalJson(input.identity);
  const origin = new URL(`http://${input.listen}`).origin;
  const registered = new Map<string, string>();
  for (const fragment of await input.installed(input.nodeProfileFile)) {
    if (canonicalJson(fragment.identity) === key) {
      registered.set(fragment.routeId, fragment.upstream);
    }
  }
  const through = new Set<string>();
  for (const [routeId, upstream] of registered) {
    if (new URL(upstream).origin === origin) through.add(routeId);
  }
  if (input.effectiveNginx !== undefined && input.routes && input.routes.length > 0) {
    const identity = input.identity;
    const ungranted = input.routes.filter(
      (route) =>
        !registered.has(route.id) &&
        route.domains.length > 0 &&
        routeWriterOf({
          identity,
          domains: route.domains,
          includeRoot: input.includeRoot ?? null,
          ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
        }) === 'project',
    );
    if (ungranted.length > 0) {
      const effective = await safeEffectiveNginx(input.effectiveNginx);
      if (effective.status === 'ok') {
        for (const routeId of projectOwnedRoutesThroughSwitch({
          effectiveText: effective.text,
          listen: input.listen,
          routes: ungranted,
        })) {
          through.add(routeId);
        }
      }
    }
  }
  return through;
}

/**
 * The routes a zero-downtime release would move that the front proxy still sends straight to their
 * processes: node-managed ones, which a release that restarts its processes puts behind the switch
 * itself, and project-owned ones, whose vhost the project points at the switch once the switch holds
 * their services.
 */
export interface RoutesOutsideSwitch {
  readonly listen: string;
  readonly nodeManaged: readonly string[];
  readonly projectOwned: readonly string[];
  /** The switch services the project-owned routes go to. */
  readonly projectServices: readonly string[];
  /** Whether the switch already holds every one of those services. */
  readonly projectServicesHeld: boolean;
}

/**
 * Whether the vhost is all that is left: every route outside the switch is project-owned and the
 * switch already holds its service, so restarting the processes again would change nothing.
 */
export function onlyVhostLeft(outside: RoutesOutsideSwitch): boolean {
  return outside.nodeManaged.length === 0 && outside.projectServicesHeld;
}

function vhostStep(outside: RoutesOutsideSwitch): string {
  return `this node holds no domain grant for ${outside.projectOwned.join(', ')}, so DevKit does not edit nginx — point your nginx vhost proxy_pass (directly or via a single-server upstream block, without a trailing URI suffix that rewrites a non-root pathPrefix, with proxy_http_version 1.1 and proxy_set_header Host $host) at http://${outside.listen}, run nginx -t and reload nginx, or configure routes.includeRoot and a domain grant in apps-profile.json`;
}

/**
 * What happens to routes outside the switch, in one sentence the release, its refusal and `explain`
 * share. While the switch lacks something only a restart gives it, a zero-downtime release restarts
 * its processes once instead of moving them (`disruptive`): that puts node-managed routes behind the
 * switch and registers the services of project-owned ones. Once only the vhost is left, the release
 * is refused with the vhost step instead of restarting again for nothing.
 */
export function describeRoutesOutsideSwitch(outside: RoutesOutsideSwitch): string {
  const { listen, nodeManaged, projectOwned } = outside;
  const all = [...nodeManaged, ...projectOwned];
  const front = `the front proxy does not yet send ${all.join(', ')} through the switch at ${listen}`;
  if (onlyVhostLeft(outside))
    return `${front}, which already holds ${outside.projectServices.join(', ')}; ${vhostStep(outside)}, then release without interruption`;
  const done = [
    ...(nodeManaged.length > 0 ? [`puts ${nodeManaged.join(', ')} behind it`] : []),
    ...(projectOwned.length > 0
      ? [`registers ${outside.projectServices.join(', ')} in it`]
      : []),
  ].join(' and ');
  const next =
    projectOwned.length > 0
      ? `; then, for ${projectOwned.join(', ')}, ${vhostStep(outside)}, and the next release moves without interruption`
      : '; the next release moves without interruption';
  return `${front}, so a zero-downtime release restarts its processes once instead of moving them (disruptive), which ${done}${next}`;
}

/** Extract `ProjectOwnedSwitchRoute` entries from resolved switch roles. */
export function switchRoleNginxRoutes(
  roles: readonly SwitchRole[],
): ProjectOwnedSwitchRoute[] {
  return roles.map((role) => ({
    id: role.routeId,
    domains: role.service.hosts ?? [],
    pathPrefix: role.service.pathPrefix ?? '/',
  }));
}

/**
 * Resolve node route ownership and effective-nginx reader for `assertRoutedThroughSwitch` /
 * `prepareDisruptivePause` without touching the real host nginx when a test injects `installed`.
 */
export async function resolveSwitchRouteNginxOptions(input: {
  readonly nodeProfileFile?: string | undefined;
  readonly usesDefaultInstalled: boolean;
  readonly effectiveNginx?: EffectiveNginxReader;
}): Promise<{
  readonly includeRoot: string | null;
  readonly domainPolicies?: readonly NodeRouteDomainPolicy[];
  readonly effectiveNginx?: EffectiveNginxReader;
  readonly ownershipKnown: boolean;
}> {
  if (!input.usesDefaultInstalled && input.effectiveNginx === undefined) {
    return { includeRoot: null, ownershipKnown: false };
  }
  const surface = await installedRouteSurface(input.nodeProfileFile);
  return {
    includeRoot: surface.ownership.includeRoot,
    ...(surface.ownership.domainPolicies
      ? { domainPolicies: surface.ownership.domainPolicies }
      : {}),
    effectiveNginx:
      input.effectiveNginx ??
      memoizedEffectiveNginx(() => surface.driver.effectiveConfig()),
    ownershipKnown: true,
  };
}

/**
 * The routes of `roles` the front proxy does not send through the switch, classified by who points
 * them at it; null when every one goes through it already.
 */
export async function routesOutsideSwitch(input: {
  client: TrafficSwitchClient;
  roles: readonly SwitchRole[];
  process: ReleaseProcessContext;
  installed: InstalledNodeRoutes;
  includeRoot?: string | null;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  effectiveNginx?: EffectiveNginxReader;
  ownershipKnown?: boolean;
}): Promise<RoutesOutsideSwitch | null> {
  if (input.roles.length === 0) return null;
  const status = await input.client.status();
  const { listen } = status;
  const identity = resolveReleaseObservationIdentity(input.process.project);
  const installedList = await input.installed(input.process.nodeProfileFile);
  const key = identity === null ? null : canonicalJson(identity);
  const registeredIds = new Set(
    key === null
      ? []
      : installedList
          .filter((fragment) => canonicalJson(fragment.identity) === key)
          .map((fragment) => fragment.routeId),
  );
  const through = await routesThroughSwitch({
    identity,
    listen,
    installed: async () => installedList,
    nodeProfileFile: input.process.nodeProfileFile,
    routes: switchRoleNginxRoutes(input.roles),
    includeRoot: input.includeRoot ?? null,
    ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
    ...(input.effectiveNginx ? { effectiveNginx: input.effectiveNginx } : {}),
  });
  const missing = input.roles.filter((role) => !through.has(role.routeId));
  if (missing.length === 0) return null;
  const nodeManaged: string[] = [];
  const projectOwned: string[] = [];
  const projectServices: string[] = [];
  const classifyOwnership = input.ownershipKnown === true && identity !== null;
  for (const role of missing) {
    const isProject =
      classifyOwnership &&
      !registeredIds.has(role.routeId) &&
      routeWriterOf({
        identity,
        domains: role.service.hosts ?? [],
        includeRoot: input.includeRoot ?? null,
        ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
      }) === 'project';
    if (isProject) {
      projectOwned.push(role.routeId);
      projectServices.push(role.service.name);
    } else {
      nodeManaged.push(role.routeId);
    }
  }
  const held = new Set(status.services.map((service) => service.name));
  return {
    listen,
    nodeManaged,
    projectOwned,
    projectServices,
    projectServicesHeld:
      projectServices.length > 0 && projectServices.every((name) => held.has(name)),
  };
}

/**
 * A zero-downtime release moves traffic the front proxy already sends through the switch. A route
 * still sent straight to its process would go there while that process stops, so the release is
 * refused here; the engine asks `routesBypassSwitch` before it starts, and runs a release that would
 * meet this refusal as one that restarts its processes, unless only the vhost is left.
 */
export async function assertRoutedThroughSwitch(
  input: Parameters<typeof routesOutsideSwitch>[0],
): Promise<void> {
  const outside = await routesOutsideSwitch(input);
  if (outside === null) return;
  throw new Error(
    `traffic-switch-routes-not-behind-switch: ${describeRoutesOutsideSwitch(outside)}`,
  );
}
