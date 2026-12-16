import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import type {
  DeploymentRouteLoggingPolicy,
  DeploymentRouteLogInventory,
  NodeRouteLoggingOwnership,
} from '../../contract/route-logging.ts';
import { initializeOwnedLogGenerations } from '../logs/log-generation-owner.ts';
import { type NodeRouteDomainPolicy, routeLoggingIdentity } from './domain-policy.ts';
import type { NginxFragmentDriver } from './driver.ts';
import {
  inspectDeploymentRouteLogInventory,
  routeLogGenerationConfigDigest,
} from './route-logging.ts';

/**
 * Computes exact `writerConfigSha256` transitions for verified project route-log sources when a
 * node changes `routes.logging.nodeId` from `from` to `to` without changing nginx directives.
 */
export function computeProjectRouteLogDigestMappings(input: {
  deployments: ReadonlyArray<{
    readonly identity: ReleaseObservationIdentity;
    readonly routes: ReadonlyArray<{
      readonly id: string;
      readonly domains: readonly string[];
      readonly logging?: DeploymentRouteLoggingPolicy;
    }>;
  }>;
  from: string;
  to: string;
  ownership: NodeRouteLoggingOwnership;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  effectiveConfig: string;
  capturedAt: string;
}): Map<string, { readonly from: string; readonly to: string }> {
  const mappings = new Map<string, { readonly from: string; readonly to: string }>();
  const ownershipFrom: NodeRouteLoggingOwnership = {
    ...input.ownership,
    nodeId: input.from,
  };
  const ownershipTo: NodeRouteLoggingOwnership = { ...input.ownership, nodeId: input.to };
  for (const deployment of input.deployments) {
    for (const route of deployment.routes) {
      if (!route.logging) continue;
      const routeId = routeLoggingIdentity({
        identity: deployment.identity,
        routeId: route.id,
        domains: route.domains,
        domainPolicies: input.domainPolicies,
      });
      const domains = [...route.domains];
      const before = inspectDeploymentRouteLogInventory({
        identity: deployment.identity,
        routeId,
        domains,
        policy: route.logging,
        ownership: ownershipFrom,
        effectiveConfig: input.effectiveConfig,
        capturedAt: input.capturedAt,
      });
      if (before.status !== 'verified') continue;
      const after = inspectDeploymentRouteLogInventory({
        identity: deployment.identity,
        routeId,
        domains,
        policy: route.logging,
        ownership: ownershipTo,
        effectiveConfig: input.effectiveConfig,
        capturedAt: input.capturedAt,
      });
      if (after.status !== 'verified') continue;
      for (const source of before.sources) {
        if (source.scope !== 'project') continue;
        mappings.set(source.sourceId, {
          from: before.writerConfigSha256,
          to: after.writerConfigSha256,
        });
      }
    }
  }
  return mappings;
}

export async function verifyInstalledRouteLogging(input: {
  identity: ReleaseObservationIdentity;
  routeId: string;
  domains: string[];
  policy: DeploymentRouteLoggingPolicy;
  ownership: NodeRouteLoggingOwnership;
  driver: NginxFragmentDriver;
  stateRoot: string;
  now?: () => Date;
}): Promise<DeploymentRouteLogInventory> {
  const effective = await input.driver.effectiveConfig();
  if (effective.status !== 'ok')
    throw new Error('effective configuration unavailable after reload');
  const capturedAt = (input.now ?? (() => new Date()))().toISOString();
  const inventory = inspectDeploymentRouteLogInventory({
    identity: input.identity,
    routeId: input.routeId,
    domains: input.domains,
    policy: input.policy,
    ownership: input.ownership,
    effectiveConfig: effective.text,
    capturedAt,
    activatedAt: capturedAt,
  });
  if (inventory.status !== 'verified') throw new Error(inventory.reasons.join('; '));
  const writers = await input.driver.inspectLogWriters?.({
    sources: inventory.sources,
    inventorySha256: inventory.inventorySha256,
    capturedAt,
  });
  if (writers?.status !== 'verified')
    throw new Error(writers?.reasons.join('; ') ?? 'writer-proof-missing');
  for (const source of inventory.sources) {
    await initializeOwnedLogGenerations({
      stateRoot: input.stateRoot,
      source,
      configDigest: routeLogGenerationConfigDigest({
        source,
        inventory,
        ownership: input.ownership,
      }),
      onOwnerBindingChange: 'reseal',
      ...(input.now ? { now: input.now } : {}),
    });
  }
  return inventory;
}
