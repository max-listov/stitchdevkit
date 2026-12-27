import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseRouteUpstreams } from '../../contract/adapters.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { scopedPortVariableKey } from '../../contract/port-variable.ts';
import { installedRouteLogging } from '../../contract/route-logging.ts';
import type { DeploymentRouteRole, RuntimeRoute } from '../../contract/routing.ts';
import { servedDirectory } from '../../contract/static-site-contract.ts';
import { acceptedRouteDomainPolicy } from '../../node/route/domain-policy.ts';
import {
  type DeploymentRouteOutcome,
  type NodeRouteOwnership,
  planDeploymentRoute,
} from '../../node/route/plan.ts';
import { renderDeploymentRouteFragment } from '../../node/route/render.ts';

export type ActivationRoutePlan = ReturnType<typeof planDeploymentRoute>;

/** A route of files is served from a deployment's own root; without one there is nothing to name. */
function servingRoot(runtimeRoot: string | undefined): string {
  if (runtimeRoot === undefined)
    throw new Error(
      'static-route-runtime-root-unknown: a route that serves files needs the runtime root of its deployment',
    );
  return runtimeRoot;
}

/**
 * The plan of one declared route on this node: its role, its domains and listeners, the port the
 * node issued for its upstream (scoped to its target first), and the directory a route of files
 * serves.
 */
export function activationRoutePlanner(input: {
  identity: ReleaseObservationIdentity;
  issuedPorts: Readonly<Record<string, string>>;
  nodeOwnsRouteLogs: boolean;
  runtimeRoot?: string;
  /** Routes the supervisor moves through one address of its own, the node's traffic switch. */
  upstreams?: ReleaseRouteUpstreams;
}): (route: RuntimeRoute) => ActivationRoutePlan {
  const through = input.upstreams
    ? {
        at: new URL(`http://${input.upstreams.listen}`),
        routes: new Set(input.upstreams.routes),
      }
    : null;
  return (route) => {
    const declared = route.upstream === undefined ? null : new URL(route.upstream);
    const upstream = declared && through?.routes.has(route.id) ? through.at : declared;
    const issued = route.upstreamPortEnvironmentName
      ? (input.issuedPorts[
          scopedPortVariableKey(route.targetId, route.upstreamPortEnvironmentName)
        ] ?? input.issuedPorts[route.upstreamPortEnvironmentName])
      : undefined;
    const logging = installedRouteLogging(route.logging, input.nodeOwnsRouteLogs);
    const role: DeploymentRouteRole = {
      id: route.id,
      targetId: route.targetId,
      pathPrefix: route.pathPrefix,
      exposure: route.exposure,
      tls: route.tls,
      ...(logging ? { logging } : {}),
    };
    return planDeploymentRoute({
      identity: input.identity,
      role,
      binding: {
        domains: [...route.domains],
        listeners: route.listeners.map((one) => ({ ...one })),
        ...(upstream
          ? {
              upstreamPort: Number(
                upstream === declared ? (issued ?? upstream.port) : upstream.port,
              ),
              upstreamHost: upstream.hostname,
            }
          : {}),
        ...(route.serving
          ? {
              serving: {
                directory: servedDirectory(servingRoot(input.runtimeRoot), route.serving),
                cleanUrls: route.serving.cleanUrls,
                immutablePrefixes: [...route.serving.immutablePrefixes],
                ...(route.serving.notFoundPage
                  ? { notFoundPage: route.serving.notFoundPage }
                  : {}),
              },
            }
          : {}),
      },
    });
  };
}

function fragmentUnverifiable(detail: string): DeploymentRouteOutcome {
  return { status: 'refused', reason: 'fragment-unverifiable', detail, changed: [] };
}

/**
 * The routes this node may install, one vhost per set of domains, each rendered once before
 * anything is written.
 *
 * A route whose domains no grant of the node accepts is not the node's to install and is left
 * out. Two sets that share a domain cannot be two vhosts, and a fragment that does not render is
 * refused here, before the reload lock is taken and before a byte on disk changes.
 */
export function groupActivationRoutes(input: {
  routes: readonly RuntimeRoute[];
  identity: ReleaseObservationIdentity;
  ownership: NodeRouteOwnership;
  plan: (route: RuntimeRoute) => ActivationRoutePlan;
}): { groups: Map<string, RuntimeRoute[]> } | { refused: DeploymentRouteOutcome } {
  const { identity, ownership } = input;
  const groups = new Map<string, RuntimeRoute[]>();
  for (const route of input.routes) {
    if (
      !acceptedRouteDomainPolicy({
        identity,
        domains: route.domains,
        domainPolicies: ownership.domainPolicies,
      })
    )
      continue;
    const key = canonicalJson([...route.domains].sort());
    const group = groups.get(key) ?? [];
    group.push(route);
    groups.set(key, group);
  }
  const domainGroups = new Map<string, string>();
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    for (const domain of first.domains) {
      const previous = domainGroups.get(domain);
      if (previous !== undefined && previous !== key)
        return {
          refused: fragmentUnverifiable(
            'Overlapping domain sets cannot be installed as separate vhosts',
          ),
        };
      domainGroups.set(domain, key);
    }
    const plan = input.plan(first);
    if (plan.kind !== 'route') continue;
    const companions = group
      .slice(1)
      .map(input.plan)
      .filter((one) => one.kind === 'route');
    const policy =
      acceptedRouteDomainPolicy({
        identity,
        domains: first.domains,
        domainPolicies: ownership.domainPolicies,
      }) ?? undefined;
    try {
      renderDeploymentRouteFragment({
        identity,
        role: plan.role,
        binding: plan.binding,
        exposure: plan.exposure,
        bindAddress: ownership.exposureAddresses[plan.exposure] ?? '',
        companions,
        domainPolicy: policy,
        loggingOwnership: ownership.logging,
      });
    } catch (cause) {
      return {
        refused: fragmentUnverifiable(
          cause instanceof Error ? cause.message : String(cause),
        ),
      };
    }
  }
  return { groups };
}

/**
 * The names a release declares and this node grants to no deployment of it, each with the grant to add.
 *
 * It is said and refuses nothing: a server written by hand or a proxy on another machine may answer
 * for the name. Unsaid, a release ends green while the name shows the default page of nginx. A node
 * that writes no routes has nothing to grant.
 */
export function ungrantedRouteNotices(input: {
  /** The names of each route, as the passport places them. */
  names: readonly (readonly string[])[];
  identity: ReleaseObservationIdentity | null;
  ownership: NodeRouteOwnership;
}): string[] {
  const { identity, ownership } = input;
  if (identity === null || !ownership.includeRoot) return [];
  const notices = new Map<string, string>();
  for (const names of input.names) {
    const domains = [...names].sort();
    const granted = acceptedRouteDomainPolicy({
      identity,
      domains,
      ...(ownership.domainPolicies ? { domainPolicies: ownership.domainPolicies } : {}),
    });
    if (domains.length === 0 || granted !== null) continue;
    notices.set(
      domains.join(', '),
      `no route is written for ${domains.join(', ')}: this node grants the name to no deployment of this project. To have it written, add to routes.domainPolicies of the node profile: ${JSON.stringify({ identity, domains })}`,
    );
  }
  return [...notices.values()];
}
