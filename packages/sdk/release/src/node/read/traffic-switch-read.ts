import path from 'node:path';
import { installedRouteSurface } from '../../engine/stages/activation-route-surface.ts';
import {
  DEFAULT_HOST_APPS_CATALOG_FILE,
  readHostAppsCatalog,
} from '../../host-apps/catalog.ts';
import { inspectTrafficSwitchNode } from '../../traffic-switch/node-inspect.ts';
import type { TrafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
import {
  type EffectiveNginxReader,
  memoizedEffectiveNginx,
} from '../../traffic-switch/node-nginx-routes.ts';
import type { TrafficSwitchNodeReport } from '../../traffic-switch/node-report.ts';
import { readExpectedSwitchServices } from '../../traffic-switch/node-services.ts';

/**
 * What the node says of its traffic switch, the one report `apps doctor` and the node read
 * service both answer with: the declaration, the installed binary and its version, the service as
 * systemd holds it, the switch's own answer, and every route sending traffic through it (node-
 * installed fragments and verified project-owned vhosts) with its deployment's port, its standby
 * port, where the switch sends it now and what still drains.
 *
 * The routes, the domain grants that may name an nginx `upstream` block for them, and nginx's
 * configuration are read from the node whose profile this process reads (`profileFile`); a node
 * without a profile reads the default state root and has no grants. The `nginx -T` read is
 * memoized lazily so it runs at most once per inspection.
 */
export async function readNodeTrafficSwitch(
  input: {
    profileFile?: string;
    layout?: TrafficSwitchNodeLayout;
    effectiveNginx?: EffectiveNginxReader;
    socketState?: NonNullable<
      Parameters<typeof inspectTrafficSwitchNode>[0]
    >['socketState'];
    serviceState?: NonNullable<
      Parameters<typeof inspectTrafficSwitchNode>[0]
    >['serviceState'];
  } = {},
): Promise<TrafficSwitchNodeReport> {
  const surface = await installedRouteSurface(input.profileFile);
  const stateRoot = surface.stateRoot ?? path.dirname(DEFAULT_HOST_APPS_CATALOG_FILE);
  const { includeRoot, domainPolicies } = surface.ownership;
  const effectiveNginx = memoizedEffectiveNginx(
    input.effectiveNginx ?? (() => surface.driver.effectiveConfig()),
  );
  return inspectTrafficSwitchNode({
    ...(input.layout ? { layout: input.layout } : {}),
    ...(input.socketState ? { socketState: input.socketState } : {}),
    ...(input.serviceState ? { serviceState: input.serviceState } : {}),
    expectedServices: (listen) =>
      readExpectedSwitchServices({
        stateRoot,
        listen,
        includeRoot,
        ...(domainPolicies ? { domainPolicies } : {}),
        effectiveNginx,
      }),
    effectiveNginx,
    catalog: () =>
      // tolerates: absent or unreadable catalog is already surfaced through expectedServices.
      readHostAppsCatalog(path.join(stateRoot, 'catalog.json')).catch(() => null),
  });
}
