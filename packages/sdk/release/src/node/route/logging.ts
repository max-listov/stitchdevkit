import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import type {
  DeploymentRouteLoggingPolicy,
  DeploymentRouteLogInventory,
  NodeRouteLoggingOwnership,
} from '../../contract/route-logging.ts';
import { initializeOwnedLogGenerations } from '../logs/log-generation-owner.ts';
import type { NginxFragmentDriver } from './driver.ts';
import {
  inspectDeploymentRouteLogInventory,
  routeLogGenerationConfigDigest,
} from './route-logging.ts';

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
