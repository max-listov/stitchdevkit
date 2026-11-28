import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import { identityKey } from './release-identity.ts';
import { readState, withObservationIndexLock, writeState } from './release-state.ts';

/** Membership ends only through explicit retirement, never through a missing source. */
export async function retireNodeReleaseObservationSource(input: {
  catalogFile: string;
  stateRoot: string;
  identity: ReleaseObservationIdentity;
}): Promise<void> {
  await withHostAppsCatalogLock(input.catalogFile, () =>
    withObservationIndexLock(input.stateRoot, async () => {
      const key = identityKey(input.identity);
      const catalog = await readHostAppsCatalog(input.catalogFile);
      if (catalog.deployments.some((entry) => identityKey(entry.identity) === key))
        throw new Error('deployment-retire-observation-catalog-active');
      const { state } = await readState(input.stateRoot);
      const checkpoint = state.checkpoints[key];
      if (!checkpoint || (!checkpoint.accepted && !checkpoint.active)) return;
      checkpoint.accepted = false;
      checkpoint.active = false;
      await writeState(input.stateRoot, state);
    }),
  );
}
