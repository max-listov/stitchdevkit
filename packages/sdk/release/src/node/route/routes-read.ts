import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { DeclaredNodeRouteSchema } from '../../contract/declared-node-route.ts';
import { NotApplicableDeploymentSchema } from '../../contract/placement-applicability.ts';
import { runtimeRouteDestination } from '../../contract/static-site.ts';
import { readDeploymentReservations } from '../../deployment/reservation-registry.ts';
import { standbyReservationOf } from '../../deployment/standby-reservation.ts';
import {
  catalogNotApplicable,
  DEFAULT_HOST_APPS_CATALOG_FILE,
  readHostAppsCatalog,
} from '../../host-apps/catalog.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import type { TrafficSwitchClient } from '../../traffic-switch/client.ts';
import {
  extractTargetHealthProbe,
  readSwitchBindingObservation,
  resolveDeclaredRouteSwitchBinding,
  type SwitchBindingObservation,
} from '../../traffic-switch/declared-route-binding.ts';
import type { TrafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
import { acceptedRouteDomainPolicy } from './domain-policy.ts';
import { nodeRouteOwnership } from './plan.ts';
import { NodeRouteRegistrySchema, readNodeRouteRegistry } from './registry.ts';

/**
 * What this node meant to serve, in the two halves a reader has to tell apart.
 *
 * The registry answers which fragments this node recorded writing. The router
 * answers whether it has a namespace, and each declaration separately names its
 * permitted writer. A node can own a namespace while a project keeps its own
 * vhost; TLS or log ownership does not grant that vhost to the node.
 *
 * Registry membership proves neither current file bytes nor actual serving.
 * Effective route observation supplies that independent evidence. An unwritten
 * project-owned route remains declared, and an old registry entry does not grant
 * permission after its exact deployment/domain policy has been withdrawn.
 */
export const NodeRoutesReadResultSchema = z.strictObject({
  schema: z.literal('node-routes-read/v1'),
  /** Whether this node was given a part of the nginx tree, and which. */
  router: z.strictObject({ owns: z.boolean(), includeRoot: z.string().nullable() }),
  /** The fragments this node wrote, as it wrote them. */
  registry: NodeRouteRegistrySchema,
  /** The routes the catalog's deployments declare, written or not. */
  declared: z.array(DeclaredNodeRouteSchema),
  /** The deployments that declare they have no routes, with the reason each gives. */
  notApplicable: z.array(NotApplicableDeploymentSchema),
});
export type NodeRoutesReadResult = z.infer<typeof NodeRoutesReadResultSchema>;

/** Whether the node owns nginx generation for a deployment route, or the project owns its vhost. */
export function routeWriterOf(input: {
  readonly identity: Parameters<typeof acceptedRouteDomainPolicy>[0]['identity'];
  readonly domains: readonly string[];
  readonly includeRoot: string | null;
  readonly domainPolicies?: Parameters<
    typeof acceptedRouteDomainPolicy
  >[0]['domainPolicies'];
}): 'node' | 'project' {
  return input.includeRoot !== null &&
    acceptedRouteDomainPolicy({
      identity: input.identity,
      domains: input.domains,
      ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
    }) !== null
    ? 'node'
    : 'project';
}

/**
 * A damaged registry still refuses, because it is read by the same reader.
 *
 * The catalog is read second and separately: a node whose catalog cannot be read
 * has bigger problems than routes, and the refusal names that file rather than
 * turning into an empty list of declarations.
 */
export async function readNodeRoutes(input: {
  profile: HostAppsProfile;
  switchLayout?: TrafficSwitchNodeLayout;
  switchClient?: TrafficSwitchClient;
  switchObservation?: SwitchBindingObservation;
}): Promise<NodeRoutesReadResult> {
  const registry = await readNodeRouteRegistry(input.profile.stateRoot);
  const ownership = nodeRouteOwnership(input.profile);
  const catalog = await readHostAppsCatalog(
    path.join(input.profile.stateRoot, 'catalog.json'),
  );
  const isHostStateRoot =
    path.resolve(input.profile.stateRoot) ===
    path.resolve(path.dirname(DEFAULT_HOST_APPS_CATALOG_FILE));
  const [switchObservation, reservations] = await Promise.all([
    input.switchObservation !== undefined
      ? Promise.resolve(input.switchObservation)
      : readSwitchBindingObservation({
          ...(input.switchLayout ? { layout: input.switchLayout } : {}),
          ...(input.switchClient ? { client: input.switchClient } : {}),
          enableHostSwitch: isHostStateRoot,
        }),
    readDeploymentReservations(input.profile.stateRoot)
      .then((res) => res.reservations)
      // tolerates: absent or unreadable reservations still allows canonical switch target checks.
      .catch(() => []),
  ]);
  const standbyFor = (
    identity: (typeof catalog.deployments)[number]['identity'],
    upstream: string | undefined,
  ): string | null => {
    const parsed = upstream ? URL.parse(upstream) : null;
    if (parsed === null || parsed.port === '') return null;
    const port = Number(parsed.port);
    const role = reservations.find(
      (entry) =>
        canonicalJson(entry.identity) === canonicalJson(identity) && entry.port === port,
    );
    const standbyPort =
      role === undefined
        ? undefined
        : standbyReservationOf(reservations, role.identity, role.variable)?.port;
    return standbyPort === undefined ? null : `${parsed.hostname}:${standbyPort}`;
  };
  const written = new Set(
    registry.routes.map(
      (fragment) =>
        `${fragment.identity.projectId} ${fragment.identity.deploymentId} ${fragment.identity.environment} ${fragment.routeId}`,
    ),
  );
  const declared = catalog.deployments.flatMap((deployment) =>
    deployment.routes.map((route) => {
      const target = deployment.targets.find((one) => one.id === route.targetId);
      const upstream = runtimeRouteDestination(route, deployment.runtimeRoot);
      return {
        identity: deployment.identity,
        routeId: route.id,
        targetId: route.targetId,
        domains: [...route.domains],
        upstream,
        pathPrefix: route.pathPrefix,
        writer: routeWriterOf({
          identity: deployment.identity,
          domains: route.domains,
          includeRoot: ownership.includeRoot,
          domainPolicies: ownership.domainPolicies,
        }),
        installed: written.has(
          `${deployment.identity.projectId} ${deployment.identity.deploymentId} ${deployment.identity.environment} ${route.id}`,
        ),
        healthProbe: extractTargetHealthProbe(target),
        switchBinding: resolveDeclaredRouteSwitchBinding({
          identity: deployment.identity,
          routeId: route.id,
          domains: route.domains,
          pathPrefix: route.pathPrefix,
          upstream: route.upstream ?? null,
          standbyTarget: standbyFor(deployment.identity, route.upstream),
          observation: switchObservation,
        }),
      };
    }),
  );
  return NodeRoutesReadResultSchema.parse({
    schema: 'node-routes-read/v1',
    router: {
      owns: ownership.includeRoot !== null,
      includeRoot: ownership.includeRoot,
    },
    registry,
    declared,
    notApplicable: catalogNotApplicable(catalog, 'routes'),
  });
}
