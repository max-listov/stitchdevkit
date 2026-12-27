import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  extractTargetHealthProbe,
  resolveDeclaredRouteSwitchBinding,
  type SwitchBindingObservation,
} from '../traffic-switch/declared-route-binding.ts';
import type { NodeSwitchRoutes } from '../traffic-switch/node-routes.ts';
import type { HostAppRow, HostAppsCatalog } from './contract.ts';
import { sameIdentity } from './snapshot-inactive-rows.ts';

function switchObservationFromRoutes(
  routes: NodeSwitchRoutes | null,
): SwitchBindingObservation {
  if (routes === null) {
    return {
      status: 'unavailable',
      detail: 'traffic switch was not inspected for this snapshot',
    };
  }
  if (routes.status === 'undeclared') return { status: 'switch-absent' };
  if (routes.status === 'unavailable') {
    return { status: 'unavailable', detail: `${routes.reason}: ${routes.detail}` };
  }
  if (routes.switchStatus !== undefined) {
    return { status: 'observed', switch: routes.switchStatus };
  }
  return {
    status: 'unavailable',
    detail: 'traffic switch status snapshot unavailable in projected route view',
  };
}

/**
 * The row with declared catalog routes, health probe, and where the node sends its routes'
 * traffic, from one read of the node's switch for the whole snapshot.
 *
 * `routes` and `healthProbe` come directly from `catalog.json` and the live `devkit-switch`
 * snapshot so readers never guess domains or readiness paths from nginx. `traffic` keeps its
 * exact existing semantics (`switch` / `direct` / `unavailable`, omitted when unrouted or unread).
 */
export function withHostAppTraffic(
  row: HostAppRow,
  catalog: HostAppsCatalog,
  routes: NodeSwitchRoutes | null,
): HostAppRow {
  const { targetId, ...deployment } = row.identity;
  const catalogDeployment = catalog.deployments.find((entry) =>
    sameIdentity(entry.identity, deployment),
  );
  const target = catalogDeployment?.targets.find((one) => one.id === targetId);
  const healthProbe = extractTargetHealthProbe(target);
  const declaredRoutes = (catalogDeployment?.routes ?? []).filter(
    (route) => route.targetId === targetId,
  );

  const observation = switchObservationFromRoutes(routes);
  const standbyLookup =
    routes?.status === 'observed' ? routes.standbyByIdentityPort : undefined;
  const identityKey = canonicalJson(deployment);

  const projectedRoutes: HostAppRow['routes'] =
    declaredRoutes.length > 0
      ? declaredRoutes.map((route) => {
          const parsedUpstream = route.upstream ? URL.parse(route.upstream) : null;
          const standbyPort = parsedUpstream?.port
            ? standbyLookup?.get(`${identityKey}\u0000${parsedUpstream.port}`)
            : undefined;
          const standbyTarget =
            standbyPort !== undefined && parsedUpstream
              ? `${parsedUpstream.hostname}:${standbyPort}`
              : null;
          return {
            routeId: route.id,
            targetId: route.targetId,
            domains: [...route.domains],
            pathPrefix: route.pathPrefix,
            upstream: route.upstream ?? null,
            switchBinding: resolveDeclaredRouteSwitchBinding({
              identity: deployment,
              routeId: route.id,
              domains: route.domains,
              pathPrefix: route.pathPrefix,
              upstream: route.upstream ?? null,
              standbyTarget,
              observation,
            }),
          };
        })
      : undefined;

  let next: HostAppRow = {
    ...row,
    ...(projectedRoutes !== undefined ? { routes: projectedRoutes } : {}),
    ...(healthProbe !== null ? { healthProbe } : {}),
  };

  if (routes === null) return next;
  const served = declaredRoutes.filter((route) => route.upstream !== undefined);
  if (served.length === 0) return next;
  if (routes.status === 'undeclared') {
    next = { ...next, traffic: { via: 'direct' } };
    return next;
  }
  if (routes.status === 'unavailable') {
    next = {
      ...next,
      traffic: { via: 'unavailable', reason: routes.reason, detail: routes.detail },
    };
    return next;
  }
  const views = routes.views.filter(
    (view) =>
      view.targetId === targetId &&
      view.identity !== null &&
      sameIdentity(view.identity, deployment),
  );
  if (views.length === 0) {
    next = { ...next, traffic: { via: 'direct' } };
    return next;
  }
  return {
    ...next,
    traffic: {
      via: 'switch',
      routes: views.map((view) => ({
        route: view.route,
        service: view.service,
        slot: view.slot,
        target: view.target,
        draining: view.draining.length > 0,
      })),
    },
  };
}
