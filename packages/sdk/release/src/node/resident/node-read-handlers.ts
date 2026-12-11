import path from 'node:path';
import { devkitVersion } from '../../../../src/devkit-version.ts';
import { createHostAppsPresentationAssetReader } from '../../host-apps/presentation.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { createDefaultHostAppsDriver } from '../../host-apps/systemd-driver.ts';
import { readNodeExecutionCapability } from '../../system/execution-capability.ts';
import { readNodeDevStands } from '../dev-stands/read.ts';
import { createDevStandsReadCache } from '../dev-stands/read-cache.ts';
import type { RoleControlOptions } from '../dev-stands/role-control.ts';
import { createNodeEventIndexer } from '../events/indexer.ts';
import { createNodeEventJournal } from '../events/journal.ts';
import { readNodeTargetLog } from '../logs/target-log-read.ts';
import { createNodeReleaseObservationExporter } from '../observation/release-exporter.ts';
import { readNodePortMap } from '../port-map.ts';
import { readNodeDatabases } from '../read/databases-read.ts';
import { readNodePlane } from '../read/plane-read.ts';
import { readNodeTargets } from '../read/targets-read.ts';
import { readNodeTrafficSwitch } from '../read/traffic-switch-read.ts';
import { readNodePublications } from '../release/publication-registry.ts';
import { readNodeRoutes } from '../route/routes-read.ts';
import { assembleNodeSnapshot } from '../snapshot/assemble.ts';
import type { ResidentNodeReadHandlers } from './node-read-dispatch.ts';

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
  devStandSystemdUnitDir?: string | null;
  devStandRoleOptions?: RoleControlOptions;
}): Promise<{ handlers: ResidentNodeReadHandlers; profile: HostAppsProfile }> {
  const resolvedProfileFile = await resolveHostAppsProfileFile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  const profile = await readHostAppsProfile({ profileFile: resolvedProfileFile });
  const operator = await createInstalledHostAppsOperator({
    profileFile: resolvedProfileFile,
  });
  const catalogFile = path.join(profile.stateRoot, 'catalog.json');
  const exporter = createNodeReleaseObservationExporter({
    catalogFile,
    stateRoot: path.join(path.dirname(profile.stateRoot), 'node-release-observation'),
    nodeId: profile.nodeId,
  });
  const { lifetime } = input;
  const devStandsCache = createDevStandsReadCache({ signal: lifetime });
  const eventJournal = createNodeEventJournal({ stateRoot: profile.stateRoot });
  const eventIndexer = createNodeEventIndexer({
    journal: eventJournal,
    stateRoot: profile.stateRoot,
    ...(input.profileFile ? { profileFile: input.profileFile } : {}),
    readObservations: (req) => exporter.reconcileAndRead(req, lifetime),
  });
  eventIndexer.start();
  lifetime.addEventListener('abort', () => eventIndexer.stop(), { once: true });

  const readDevStands = () =>
    readNodeDevStands({
      stateRoot: profile.stateRoot,
      cache: devStandsCache,
      ...(input.profileFile ? { profileFile: input.profileFile } : {}),
      ...(input.devStandSystemdUnitDir !== undefined
        ? { systemdUnitDir: input.devStandSystemdUnitDir }
        : {}),
      ...(input.devStandRoleOptions ? { roleOptions: input.devStandRoleOptions } : {}),
    });
  const readTrafficSwitch = () =>
    readNodeTrafficSwitch(input.profileFile ? { profileFile: input.profileFile } : {});
  const systemdDriver =
    profile.mode === 'systemd' ? createDefaultHostAppsDriver() : undefined;

  const handlers: ResidentNodeReadHandlers = {
    snapshot: () => operator.snapshot(),
    presentationAsset: createHostAppsPresentationAssetReader(operator.presentations),
    failures: (request) =>
      operator.failureEventSlice(
        request.target,
        request.limit,
        request.after ?? undefined,
      ),
    targets: (request) =>
      readNodeTargets(catalogFile, request, {
        readObservationState: exporter.readIndexState,
      }),
    observations: (request) => exporter.reconcileAndRead(request, lifetime),
    plane: () => readNodePlane({ stateRoot: profile.stateRoot }),
    ports: () => readNodePortMap({ stateRoot: profile.stateRoot }),
    routes: () => readNodeRoutes({ profile }),
    databases: () => readNodeDatabases(profile.stateRoot),
    publications: () => readNodePublications(profile.stateRoot),
    executionCapability: () =>
      readNodeExecutionCapability(
        input.profileFile ? { profileFile: input.profileFile } : {},
      ),
    devStands: readDevStands,
    trafficSwitch: readTrafficSwitch,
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
    nodeSnapshot: (request) =>
      assembleNodeSnapshot(request, {
        ...(input.profileFile ? { profileFile: input.profileFile } : {}),
        stateRoot: profile.stateRoot,
        catalogFile,
        devkitVersion: devkitVersion(),
        ...(systemdDriver ? { driver: systemdDriver } : {}),
        readEventHeadCursor: async () => {
          await eventIndexer.syncNow();
          return eventJournal.headCursor();
        },
        readHostAppsSnapshot: () => operator.snapshot(),
        readObservationState: exporter.readIndexState,
        readDevStands,
        readTrafficSwitch,
      }),
    nodeEvents: async (request, options) => {
      await eventIndexer.syncNow();
      return eventJournal.read({
        after: request.after,
        limit: request.limit,
        waitMs: request.waitMs,
        ...(request.sections ? { sections: request.sections } : {}),
        signal: options?.signal ?? lifetime,
      });
    },
    nodeTargetLog: (request, options) =>
      readNodeTargetLog(request, {
        catalogFile,
        profileFile: resolvedProfileFile,
        ...(input.devStandSystemdUnitDir !== undefined
          ? { systemdUnitDir: input.devStandSystemdUnitDir }
          : {}),
        signal: options?.signal ?? lifetime,
      }),
  };
  return { handlers, profile };
}
