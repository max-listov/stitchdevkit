import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import { standbyReservationOf } from '../deployment/standby-reservation.ts';
import type { NodeRouteDomainPolicy } from '../node/route/domain-policy.ts';
import { trafficSwitchClient } from './client.ts';
import type { TrafficSwitchStatus } from './contract.ts';
import { readTrafficSwitchNodePolicy } from './node-install.ts';
import { type TrafficSwitchNodeLayout, trafficSwitchNodeLayout } from './node-layout.ts';
import type { EffectiveNginxReader } from './node-nginx-routes.ts';
import {
  readExpectedSwitchServices,
  type SwitchRouteView,
  switchRouteViews,
} from './node-services.ts';

/**
 * What the node's switch does with the routes the node installed to it: nothing declared, each
 * route beside what the switch holds for it, or the reason that cannot be read. Never an empty
 * list for a read that did not happen.
 */
export type NodeSwitchRoutes =
  | { status: 'undeclared' }
  | {
      status: 'observed';
      listen: string;
      views: SwitchRouteView[];
      /** Full live status snapshot from the same switch read, reused for declared route bindings. */
      switchStatus?: TrafficSwitchStatus;
      /** Standby target `<host>:<port>` per `<canonicalIdentity>\0<port>`, when reservations were read. */
      standbyByIdentityPort?: ReadonlyMap<string, string>;
    }
  | {
      status: 'unavailable';
      reason: 'policy-unreadable' | 'switch-not-answering' | 'routes-unreadable';
      detail: string;
    };

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The node's switch routes, read from its declaration, its control socket and its route registry. */
export async function readNodeSwitchRoutes(input: {
  stateRoot: string;
  layout?: TrafficSwitchNodeLayout;
  includeRoot?: string | null;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  effectiveNginx?: EffectiveNginxReader;
}): Promise<NodeSwitchRoutes> {
  const layout = input.layout ?? trafficSwitchNodeLayout();
  let declared: ReturnType<typeof readTrafficSwitchNodePolicy>;
  try {
    declared = readTrafficSwitchNodePolicy(layout.settingsDirectory);
  } catch (error) {
    return { status: 'unavailable', reason: 'policy-unreadable', detail: message(error) };
  }
  if (declared === null) return { status: 'undeclared' };
  let status: TrafficSwitchStatus;
  try {
    status = await trafficSwitchClient({ socketPath: layout.controlSocket }).status();
  } catch (error) {
    return {
      status: 'unavailable',
      reason: 'switch-not-answering',
      detail: `${layout.controlSocket}: ${message(error)}`,
    };
  }
  try {
    const expected = await readExpectedSwitchServices({
      stateRoot: input.stateRoot,
      listen: status.listen,
      includeRoot: input.includeRoot ?? null,
      ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
      ...(input.effectiveNginx ? { effectiveNginx: input.effectiveNginx } : {}),
    });
    const standbyByIdentityPort = new Map<string, string>();
    // tolerates: absent reservations leaves standby lookup empty without failing route reads.
    const reservations = await readDeploymentReservations(input.stateRoot)
      .then((res) => res.reservations)
      .catch(() => []);
    for (const entry of reservations) {
      const standbyPort = standbyReservationOf(
        reservations,
        entry.identity,
        entry.variable,
      )?.port;
      if (standbyPort !== undefined) {
        standbyByIdentityPort.set(
          `${canonicalJson(entry.identity)}\u0000${entry.port}`,
          String(standbyPort),
        );
      }
    }
    return {
      status: 'observed',
      listen: status.listen,
      views: switchRouteViews(status, expected),
      switchStatus: status,
      standbyByIdentityPort,
    };
  } catch (error) {
    return { status: 'unavailable', reason: 'routes-unreadable', detail: message(error) };
  }
}
