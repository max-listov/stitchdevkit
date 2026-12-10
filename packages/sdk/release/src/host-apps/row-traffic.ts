import type { NodeSwitchRoutes } from '../traffic-switch/node-routes.ts';
import type { HostAppRow, HostAppsCatalog } from './contract.ts';
import { sameIdentity } from './snapshot-inactive-rows.ts';

/**
 * The row with where the node sends its routes' traffic, from one read of the node's switch for the
 * whole snapshot. A row no route of a running role serves is left as it is, and so is every row
 * when nobody read the switch (`routes` null): saying `direct` there would be a guess.
 */
export function withHostAppTraffic(
  row: HostAppRow,
  catalog: HostAppsCatalog,
  routes: NodeSwitchRoutes | null,
): HostAppRow {
  if (routes === null) return row;
  const { targetId, ...deployment } = row.identity;
  const served = (
    catalog.deployments.find((entry) => sameIdentity(entry.identity, deployment))
      ?.routes ?? []
  ).filter((route) => route.targetId === targetId && route.upstream !== undefined);
  if (served.length === 0) return row;
  if (routes.status === 'undeclared') return { ...row, traffic: { via: 'direct' } };
  if (routes.status === 'unavailable')
    return {
      ...row,
      traffic: { via: 'unavailable', reason: routes.reason, detail: routes.detail },
    };
  const views = routes.views.filter(
    (view) =>
      view.targetId === targetId &&
      view.identity !== null &&
      sameIdentity(view.identity, deployment),
  );
  if (views.length === 0) return { ...row, traffic: { via: 'direct' } };
  return {
    ...row,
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
