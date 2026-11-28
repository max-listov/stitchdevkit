import path from 'node:path';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { nodeRouteOwnership } from '../../node/route/plan.ts';
import type { createRuntimeEffectDriver } from '../driver/drivers.ts';
import { readNodeThirdPartyDeclarations } from '../driver/third-party.ts';
import { attributeRuntimeTarget } from '../target/attribution.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import {
  type createObservedTargetRegistry,
  listObservedTargets,
} from '../target/observed-targets.ts';
import {
  attributeRuntimeRepository,
  createRuntimeRepositoryReader,
} from '../target/repository.ts';
import { readNodeUnitDeclarations } from '../target/unit-declarations.ts';
import { readRuntimeInstallation } from './installation-read.ts';

/** What every driver of a node sees, attributed to the definitions, deployments and repositories that own it. */
export function createInstalledObservedTargets(input: {
  profile: HostAppsProfile;
  platform: NodeJS.Platform;
  currentBoot: () => Promise<string>;
  catalog: RuntimeCatalogOwner;
  observations: ReturnType<typeof createObservedTargetRegistry>;
  targetAdapters: Parameters<typeof createRuntimeEffectDriver>[0];
}) {
  const { catalog, observations, targetAdapters, platform, currentBoot } = input;
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const [definitions, deployments, unitDeclarations, thirdParty] = await Promise.all([
      catalog.list(),
      readHostAppsCatalog(path.join(input.profile.stateRoot, 'catalog.json')),
      readNodeUnitDeclarations(input.profile.stateRoot),
      readNodeThirdPartyDeclarations(input.profile.stateRoot),
    ]);
    const repositoryOf = createRuntimeRepositoryReader(signal);
    const [observed, installation] = await Promise.all([
      listObservedTargets({
        adapters: targetAdapters,
        registry: observations,
        nodeId: input.profile.nodeId,
        bootId: currentBoot,
        signal,
        attribute: async (sighting) =>
          attributeRuntimeRepository(
            attributeRuntimeTarget({
              target: sighting.target,
              definitions: definitions.definitions,
              catalog: deployments,
              sighting,
              unitDeclarations: unitDeclarations.declarations,
              thirdPartyDeclarations: thirdParty.declarations,
            }),
            repositoryOf,
            sighting,
            signal,
          ),
      }),
      readRuntimeInstallation({
        ...(input.profile.inventory ? { policy: input.profile.inventory } : {}),
        includeRoot: nodeRouteOwnership(input.profile).includeRoot,
        platform,
        signal,
      }),
    ]);
    return { ...observed, installation };
  };
}
