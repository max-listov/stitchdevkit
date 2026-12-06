import path from 'node:path';
import { createHostAppsPresentationAssetReader } from '../../host-apps/presentation.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { readNodeExecutionCapability } from '../../system/execution-capability.ts';
import { readNodeDevStands } from '../dev-stands/read.ts';
import { createDevStandsReadCache } from '../dev-stands/read-cache.ts';
import { createNodeReleaseObservationExporter } from '../observation/release-exporter.ts';
import { readNodePortMap } from '../port-map.ts';
import { readNodeDatabases } from '../read/databases-read.ts';
import { readNodePlane } from '../read/plane-read.ts';
import { readNodeTargets } from '../read/targets-read.ts';
import { readNodePublications } from '../release/publication-registry.ts';
import { readNodeRoutes } from '../route/routes-read.ts';
import type { ResidentNodeReadHandlers } from './node-read-processor.ts';

/**
 * The read handlers a node with an installed profile answers with.
 *
 * The observation page, a receipt and a log slice reconcile first. A receipt or a log
 * slice named by a reference the node has not yet taken in reads as an unknown
 * reference, which is the same answer as a reference that never existed — and the two
 * are not the same fact.
 */
export async function installedNodeReadHandlers(input: {
  profileFile?: string;
  lifetime: AbortSignal;
}): Promise<{ handlers: ResidentNodeReadHandlers; profile: HostAppsProfile }> {
  const profile = await readHostAppsProfile({ profileFile: input.profileFile });
  const operator = await createInstalledHostAppsOperator({
    profileFile: input.profileFile,
  });
  const catalogFile = path.join(profile.stateRoot, 'catalog.json');
  const exporter = createNodeReleaseObservationExporter({
    catalogFile,
    stateRoot: path.join(path.dirname(profile.stateRoot), 'node-release-observation'),
    nodeId: profile.nodeId,
  });
  const { lifetime } = input;
  const devStandsCache = createDevStandsReadCache({ signal: lifetime });
  const handlers: ResidentNodeReadHandlers = {
    snapshot: () => operator.snapshot(),
    presentationAsset: createHostAppsPresentationAssetReader(operator.presentations),
    failures: (request) =>
      operator.failureEventSlice(
        request.target,
        request.limit,
        request.after ?? undefined,
      ),
    targets: (request) => readNodeTargets(catalogFile, request),
    observations: async (request) => {
      await exporter.reconcile(lifetime);
      return exporter.read(request, lifetime);
    },
    plane: () => readNodePlane({ stateRoot: profile.stateRoot }),
    ports: () => readNodePortMap({ stateRoot: profile.stateRoot }),
    routes: () => readNodeRoutes({ profile }),
    databases: () => readNodeDatabases(profile.stateRoot),
    publications: () => readNodePublications(profile.stateRoot),
    executionCapability: () =>
      readNodeExecutionCapability(
        input.profileFile ? { profileFile: input.profileFile } : {},
      ),
    devStands: () =>
      readNodeDevStands({
        stateRoot: profile.stateRoot,
        cache: devStandsCache,
        ...(input.profileFile ? { profileFile: input.profileFile } : {}),
      }),
    receipt: async (request) => {
      await exporter.reconcile(lifetime);
      return exporter.readReceipt(request, lifetime);
    },
    log: async (request) => {
      await exporter.reconcile(lifetime);
      return exporter.readLog(request, lifetime);
    },
    liveLog: async (request) => {
      const first = await exporter.readLiveLog(request, lifetime);
      if (first.status === 'denied' && first.reason === 'unknown-reference') {
        await exporter.reconcile(lifetime);
        return exporter.readLiveLog(request, lifetime);
      }
      return first;
    },
  };
  return { handlers, profile };
}
