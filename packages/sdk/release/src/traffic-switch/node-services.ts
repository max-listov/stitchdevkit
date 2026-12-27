import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import { standbyReservationOf } from '../deployment/standby-reservation.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import { resolveNginxProxyUpstream } from '../node/nginx/nginx-upstreams.ts';
import {
  acceptedRouteDomainPolicy,
  type NodeRouteDomainPolicy,
} from '../node/route/domain-policy.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import { routeWriterOf } from '../node/route/routes-read.ts';
import type { TrafficSwitchStatus } from './contract.ts';
import {
  type EffectiveNginxReader,
  projectOwnedRoutesThroughSwitch,
  safeEffectiveNginx,
} from './node-nginx-routes.ts';
import { sameSwitchOwner, switchServiceName } from './service-name.ts';

/** A service the switch should hold: a route the node installed to it, and its deployment's port. */
export interface ExpectedSwitchService {
  name: string;
  route: string;
  /** `<host>:<port>` of the deployment's process, where the switch routes between releases. */
  target: string;
  /** The deployment and the target the route serves; absent where a caller names only the service. */
  identity?: ReleaseObservationIdentity;
  targetId?: string;
  /** `<host>:<port>` of the reservation's standby port, where a release's candidate listens; null without one. */
  standby?: string | null;
  /** The nginx `upstream` block the node's domain grant names for the route instead of an address; null without one. */
  upstreamAlias?: string | null;
}

type SwitchServiceFinding =
  /** The node sends a route to the switch, and the switch holds no service for it. */
  | 'switch-service-missing'
  /** The switch routes the service to an address that is not its deployment's port. */
  | 'switch-target-foreign'
  /** The switch holds the service under a different deployment owner than expected. */
  | 'switch-service-owner-mismatch'
  /** The service holds its requests: a pause outlived the release that made it. */
  | 'switch-service-paused'
  /** A target the service left still has requests or streams: a drain that did not end. */
  | 'switch-target-draining'
  /** The route's grant names an nginx `upstream` block whose server is not the switch's address. */
  | 'switch-upstream-alias-elsewhere';

/**
 * The services the routes of this node expect of its switch: every fragment the node installed to
 * the switch's address, with the port its deployment's catalog route names (the port its
 * reservation holds: a release files exactly the port the passport places the route on), the
 * standby port beside it and the `upstream` block a domain grant names for it.
 */
export async function readExpectedSwitchServices(input: {
  stateRoot: string;
  listen: string;
  includeRoot?: string | null;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  /** Effective nginx reader for ungranted project-owned routes; omitted when tests should not read host nginx. */
  effectiveNginx?: EffectiveNginxReader;
}): Promise<ExpectedSwitchService[]> {
  const origin = new URL(`http://${input.listen}`).origin;
  const registry = await readNodeRouteRegistry(input.stateRoot);
  const catalog = await readHostAppsCatalog(path.join(input.stateRoot, 'catalog.json'));
  const reservations = (await readDeploymentReservations(input.stateRoot)).reservations;
  const expected: ExpectedSwitchService[] = [];
  const registeredKeys = new Set<string>();
  const standbyFor = (
    identity: ReleaseObservationIdentity,
    port: number,
  ): string | null => {
    const role = reservations.find(
      (entry) =>
        canonicalJson(entry.identity) === canonicalJson(identity) && entry.port === port,
    );
    const standbyPort =
      role === undefined
        ? undefined
        : standbyReservationOf(reservations, role.identity, role.variable)?.port;
    return standbyPort === undefined ? null : String(standbyPort);
  };
  for (const fragment of registry.routes) {
    registeredKeys.add(`${canonicalJson(fragment.identity)}\u0000${fragment.routeId}`);
    if (new URL(fragment.upstream).origin !== origin) continue;
    const route = catalog.deployments
      .find((entry) => canonicalJson(entry.identity) === canonicalJson(fragment.identity))
      ?.routes.find((one) => one.id === fragment.routeId);
    if (route?.upstream === undefined) continue;
    const canonical = new URL(route.upstream);
    const standbyPort = standbyFor(fragment.identity, Number(canonical.port));
    const alias =
      acceptedRouteDomainPolicy({
        identity: fragment.identity,
        domains: fragment.domains,
        ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
      })?.proxyPolicies[fragment.routeId]?.upstreamAlias ?? null;
    expected.push({
      name: switchServiceName(fragment.identity, fragment.routeId),
      route: fragment.routeId,
      target: canonical.host,
      identity: fragment.identity,
      targetId: route.targetId,
      standby: standbyPort === null ? null : `${canonical.hostname}:${standbyPort}`,
      upstreamAlias: alias,
    });
  }
  if (input.effectiveNginx !== undefined) {
    const includeRoot = input.includeRoot ?? null;
    const candidates: Array<{
      readonly key: string;
      readonly identity: ReleaseObservationIdentity;
      readonly route: (typeof catalog.deployments)[number]['routes'][number];
    }> = [];
    for (const deployment of catalog.deployments) {
      const identityKey = canonicalJson(deployment.identity);
      for (const route of deployment.routes) {
        if (route.upstream === undefined || route.domains.length === 0) continue;
        const key = `${identityKey}\u0000${route.id}`;
        if (registeredKeys.has(key)) continue;
        if (
          routeWriterOf({
            identity: deployment.identity,
            domains: route.domains,
            includeRoot,
            ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
          }) !== 'project'
        )
          continue;
        candidates.push({ key, identity: deployment.identity, route });
      }
    }
    if (candidates.length > 0) {
      const effective = await safeEffectiveNginx(input.effectiveNginx);
      if (effective.status === 'ok') {
        const matched = projectOwnedRoutesThroughSwitch({
          effectiveText: effective.text,
          listen: input.listen,
          routes: candidates.map((candidate) => ({
            id: candidate.key,
            domains: candidate.route.domains,
            pathPrefix: candidate.route.pathPrefix,
          })),
        });
        for (const candidate of candidates) {
          if (!matched.has(candidate.key) || candidate.route.upstream === undefined)
            continue;
          const canonical = new URL(candidate.route.upstream);
          const standbyPort = standbyFor(candidate.identity, Number(canonical.port));
          expected.push({
            name: switchServiceName(candidate.identity, candidate.route.id),
            route: candidate.route.id,
            target: canonical.host,
            identity: candidate.identity,
            targetId: candidate.route.targetId,
            standby: standbyPort === null ? null : `${canonical.hostname}:${standbyPort}`,
            upstreamAlias: null,
          });
        }
      }
    }
  }
  return expected;
}

/** What the switch's status says of each service the routes expect of it. */
export function switchServiceFindings(
  status: TrafficSwitchStatus,
  expected: readonly ExpectedSwitchService[],
  /** The configuration nginx serves, to resolve the `upstream` blocks grants name; absent when none is named. */
  effectiveNginx?: string,
): { service: string; route: string; finding: SwitchServiceFinding }[] {
  const findings: { service: string; route: string; finding: SwitchServiceFinding }[] =
    [];
  const origin = new URL(`http://${status.listen}`).origin;
  for (const one of expected) {
    const held = status.services.find((service) => service.name === one.name);
    const add = (finding: SwitchServiceFinding) =>
      findings.push({ service: one.name, route: one.route, finding });
    if (one.upstreamAlias && effectiveNginx !== undefined) {
      const resolved = resolveNginxProxyUpstream(
        effectiveNginx,
        `http://${one.upstreamAlias}`,
      );
      if (resolved === null || new URL(resolved).origin !== origin)
        add('switch-upstream-alias-elsewhere');
    }
    if (!held) {
      add('switch-service-missing');
      continue;
    }
    if (held.target.address !== one.target) add('switch-target-foreign');
    if (
      one.identity !== undefined &&
      held.owner !== undefined &&
      !sameSwitchOwner(held.owner, one.identity)
    ) {
      add('switch-service-owner-mismatch');
    }
    if (held.state === 'paused') add('switch-service-paused');
    if (held.draining.length > 0) add('switch-target-draining');
  }
  return findings;
}

/** Where the switch sends a route now, said against the deployment's own two ports. */
type SwitchRouteSlot = 'canonical' | 'standby' | 'foreign' | 'absent';

/** One route of the node through its switch, as the switch holds it now. */
export interface SwitchRouteView {
  identity: ReleaseObservationIdentity | null;
  route: string;
  targetId: string | null;
  service: string;
  canonical: string;
  standby: string | null;
  /** The address the switch sends the route's requests to; null where it holds no such service. */
  target: string | null;
  slot: SwitchRouteSlot;
  state: 'running' | 'paused' | null;
  draining: { address: string; inflight: number; webSockets: number }[];
}

/** Each route the node expects of its switch beside what the switch holds for it. */
export function switchRouteViews(
  status: TrafficSwitchStatus,
  expected: readonly ExpectedSwitchService[],
): SwitchRouteView[] {
  return expected.map((one) => {
    const held = status.services.find((service) => service.name === one.name);
    const target = held?.target.address ?? null;
    const standby = one.standby ?? null;
    return {
      identity: one.identity ?? null,
      route: one.route,
      targetId: one.targetId ?? null,
      service: one.name,
      canonical: one.target,
      standby,
      target,
      slot:
        target === null
          ? 'absent'
          : target === one.target
            ? 'canonical'
            : target === standby
              ? 'standby'
              : 'foreign',
      state: held?.state ?? null,
      draining: (held?.draining ?? []).map(({ address, inflight, webSockets }) => ({
        address,
        inflight,
        webSockets,
      })),
    };
  });
}
