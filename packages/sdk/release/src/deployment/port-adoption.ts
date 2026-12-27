import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { NodeRouteFragment } from '../node/route/schema.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import { type PlacementReadableProject, placedTargetVariable } from './placement.ts';
import { DeploymentReservationSchema } from './reservation-contract.ts';

/**
 * Where a deployment is served today, for the node to adopt on its first release.
 *
 * `passport` is a site's `port`; `route` is the upstream of a route the node itself holds for this
 * deployment and that name (`runtime/routes.json`). Both are facts about a running product, and
 * neither is where a route points once the node holds a reservation: from then on the reservation
 * is the port.
 */
const ServedPortSchema = z.strictObject({
  port: z.number().int().min(1).max(65_535),
  source: z.enum(['passport', 'route']),
  domain: z.string().min(1),
});
type ServedPort = z.infer<typeof ServedPortSchema>;

/**
 * Every port variable the deployment reads, each with the port it is served on today, or null.
 *
 * Null asks the node to issue a port from its range. A port asks it to adopt that one when the
 * registry holds no reservation for the variable yet; a reservation, once filed, is kept across
 * releases whatever these say.
 */
export const DeploymentPortRequestsSchema = z.record(
  DeploymentReservationSchema.shape.variable,
  ServedPortSchema.nullable(),
);
export type DeploymentPortRequests = z.infer<typeof DeploymentPortRequestsSchema>;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The loopback port a node route proxies to, or null for a route of files or another host. */
export function routeUpstreamPort(upstream: string): number | null {
  const address = URL.parse(upstream);
  if (!address || !['http:', 'https:'].includes(address.protocol)) return null;
  if (!LOOPBACK_HOSTS.has(address.hostname) || address.port === '') return null;
  return Number(address.port);
}

function describeServed(served: ServedPort): string {
  return `${served.port} (${served.source === 'passport' ? 'passport site' : "the node's route for"} ${served.domain})`;
}

/**
 * What each port variable of a deployment is served on today, from its passport sites and the
 * routes the node holds for it.
 *
 * Two different ports for one variable are refused by name rather than chosen between: whichever
 * the node picked, a running product would move. A site whose target reads no port of its own (a
 * route of files) asks for none.
 */
export function deploymentPortRequests(input: {
  project: PlacementReadableProject;
  placements: readonly DeclaredPlacement[];
  identity: ReleaseObservationIdentity | null;
  routes: readonly NodeRouteFragment[];
  /** Listening address of the node's traffic switch (`host:port`); routes proxying to it do not name a process port. */
  switchListen?: string | null;
}): DeploymentPortRequests {
  const { project, identity } = input;
  const environment = identity?.environment;
  const switchOrigin = input.switchListen
    ? new URL(`http://${input.switchListen}`).origin
    : null;
  const own = identity
    ? input.routes.filter(
        (route) => canonicalJson(route.identity) === canonicalJson(identity),
      )
    : [];
  const claims = new Map<string, ServedPort[]>();
  for (const placement of input.placements) {
    if (placement.environment !== environment) continue;
    const variable = placedTargetVariable(project, placement.target);
    if (variable === undefined) continue;
    const served = claims.get(variable) ?? [];
    for (const route of own) {
      if (!route.domains.includes(placement.domain)) continue;
      if (switchOrigin !== null && URL.parse(route.upstream)?.origin === switchOrigin)
        continue;
      const port = routeUpstreamPort(route.upstream);
      if (port !== null) served.push({ port, source: 'route', domain: placement.domain });
    }
    if (placement.servedPort !== null)
      served.push({
        port: placement.servedPort,
        source: 'passport',
        domain: placement.domain,
      });
    claims.set(variable, served);
  }
  const requests: Record<string, ServedPort | null> = {};
  for (const variable of project.environmentNames?.ports ?? []) {
    const served = claims.get(variable) ?? [];
    const ports = [...new Set(served.map((one) => one.port))];
    if (ports.length > 1)
      throw new Error(
        `deployment-port-adoption-ambiguous: ${variable} is served on ${served.map(describeServed).join(' and ')}. Ports do not change under a running product, so the node will not choose between them: make the passport site's port the one its route serves, and release again`,
      );
    requests[variable] =
      served.find((one) => one.source === 'route') ?? served[0] ?? null;
  }
  return DeploymentPortRequestsSchema.parse(requests);
}

/** The refusal a release meets when the port its product is served on belongs to somebody else. */
export function adoptionRefusal(input: {
  identity: ReleaseObservationIdentity;
  variable: string;
  served: ServedPort;
  detail: string;
}): Error {
  const { identity, served } = input;
  return new Error(
    `deployment-port-adoption-refused: ${identity.projectId}/${identity.deploymentId}/${identity.environment} is served on ${describeServed(served)} for ${input.variable}, and ${input.detail}. Ports do not change under a running product, so the node issues no other port in its place: free ${served.port} from its holder, or correct the passport if the product is not served there, then release again. \`apps ports-reconcile\` shows each deployment's passport, reservation and route`,
  );
}
