import path from 'node:path';
import { devkitVersion } from '../../../../src/devkit-version.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import type { HostAppsSystemdObservation } from '../../host-apps/driver-contract.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { createHostAppsPresentationAssetReader } from '../../host-apps/presentation.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { createDefaultHostAppsDriver } from '../../host-apps/systemd-driver.ts';
import {
  createReleaseHistoryFollower,
  followingAloud,
} from '../../release-history/follow.ts';
import { readNodeReleases } from '../../release-history/read.ts';
import { releaseHistoryRootOf } from '../../release-history/store.ts';
import { readNodeExecutionCapability } from '../../system/execution-capability.ts';
import { trafficSwitchClient } from '../../traffic-switch/client.ts';
import { trafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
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
import { readNodeRoutes } from '../route/routes-read.ts';
import { readNodeRouteLogs } from '../route-logs/route-logs-read.ts';
import { assembleNodeSnapshot } from '../snapshot/assemble.ts';
import { readUnitBootStartsFromObservations } from '../snapshot/host-units.ts';
import { createScopedHostAppsDriver } from '../snapshot/scoped-systemd-observations.ts';
import type { ResidentNodeReadHandlers } from './node-read-dispatch.ts';

/** What a page of releases may weigh: the wire carries a megabyte, and the envelope escapes the text again. */
const RELEASE_HISTORY_PAGE_BYTES = 384 * 1024;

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
}): Promise<{
  handlers: ResidentNodeReadHandlers;
  profile: HostAppsProfile;
  close: () => Promise<void>;
}> {
  const selection = input.profileFile ? { profileFile: input.profileFile } : {};
  const resolvedProfileFile = await resolveHostAppsProfileFile(selection);
  const profile = await readHostAppsProfile({ profileFile: resolvedProfileFile });
  const scopedSystemd =
    profile.mode === 'systemd'
      ? createScopedHostAppsDriver(createDefaultHostAppsDriver())
      : undefined;
  const operator = await createInstalledHostAppsOperator({
    profileFile: resolvedProfileFile,
    ...(scopedSystemd ? { systemdDriver: scopedSystemd.driver } : {}),
  });
  const catalogFile = path.join(profile.stateRoot, 'catalog.json');
  const observationStateRoot = path.join(
    path.dirname(profile.stateRoot),
    'node-release-observation',
  );
  const exporter = createNodeReleaseObservationExporter({
    catalogFile,
    stateRoot: observationStateRoot,
    nodeId: profile.nodeId,
  });
  const { lifetime } = input;
  const devStandsCache = createDevStandsReadCache({ signal: lifetime });
  const eventJournal = createNodeEventJournal({ stateRoot: profile.stateRoot });
  const releaseHistory = releaseHistoryRootOf(observationStateRoot);
  const followReleases = followingAloud(
    createReleaseHistoryFollower({
      root: releaseHistory,
      publicationRoot: hostAppsPlatformPaths({}).publicationRoot,
      deployments: async () =>
        Object.values((await exporter.readIndexState()).state.checkpoints),
    }),
  );
  const eventIndexer = createNodeEventIndexer({
    journal: eventJournal,
    stateRoot: profile.stateRoot,
    runSource: selection,
    readObservations: (req) => exporter.reconcileAndRead(req, lifetime),
    followReleases,
  });
  eventIndexer.start();
  lifetime.addEventListener('abort', () => eventIndexer.stop(), { once: true });

  const readDevStands = (
    observedUnits?: ReadonlyMap<string, HostAppsSystemdObservation>,
  ) =>
    readNodeDevStands({
      stateRoot: profile.stateRoot,
      cache: devStandsCache,
      ...selection,
      ...(input.devStandSystemdUnitDir !== undefined
        ? { systemdUnitDir: input.devStandSystemdUnitDir }
        : {}),
      ...(input.devStandRoleOptions || observedUnits
        ? {
            roleOptions: {
              ...input.devStandRoleOptions,
              ...(observedUnits ? { observedUnits } : {}),
            },
          }
        : {}),
    });
  const readTrafficSwitch = () => readNodeTrafficSwitch(selection);
  const readTrafficSwitchMetrics = async () => {
    const layout = trafficSwitchNodeLayout();
    // tolerates: unreadable or absent control socket yields l7: null without failing node snapshot.
    const socketStat = await lstatOrNull(layout.controlSocket).catch(() => null);
    if (!socketStat?.isSocket()) return null;
    // tolerates: unreachable or older traffic switch without /v1/metrics yields l7: null.
    return trafficSwitchClient({
      socketPath: layout.controlSocket,
      statusTimeoutMs: 1_500,
    })
      .metrics({ windowMinutes: 15 })
      .catch(() => null);
  };
  const systemdDriver = scopedSystemd?.driver;

  const handlers: ResidentNodeReadHandlers = {
    snapshot: () => operator.snapshot({ signal: lifetime }),
    presentationAsset: createHostAppsPresentationAssetReader(operator.presentations),
    failures: (request) =>
      operator.failureEventSlice(
        request.target,
        request.limit,
        request.after ?? undefined,
        { signal: lifetime },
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
    executionCapability: () => readNodeExecutionCapability(selection),
    devStands: () => readDevStands(),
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
    nodeSnapshot: (request) => {
      const assemble = (
        observedUnits?: ReadonlyMap<string, HostAppsSystemdObservation>,
      ) =>
        assembleNodeSnapshot(request, {
          ...selection,
          stateRoot: profile.stateRoot,
          catalogFile,
          devkitVersion: devkitVersion(),
          ...(systemdDriver ? { driver: systemdDriver } : {}),
          readEventHeadCursor: async () => {
            await eventIndexer.syncNow();
            return eventJournal.headCursor();
          },
          readHostAppsSnapshot: () => operator.snapshot({ signal: lifetime }),
          readObservationState: exporter.readIndexState,
          readDevStands: () => readDevStands(observedUnits),
          ...(observedUnits
            ? {
                readUnitBootStarts: (units) =>
                  readUnitBootStartsFromObservations(units, observedUnits),
              }
            : {}),
          readTrafficSwitch,
          readTrafficSwitchMetrics,
        });
      return scopedSystemd ? scopedSystemd.runScoped(assemble) : assemble();
    },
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
    nodeRouteLogs: (request, options) =>
      readNodeRouteLogs(request, {
        stateRoot: profile.stateRoot,
        profileFile: resolvedProfileFile,
        profile,
        signal: options?.signal ?? lifetime,
      }),
    nodeReleaseHistory: async (request) => {
      await followReleases();
      return readNodeReleases(request, releaseHistory, {
        maxBytes: RELEASE_HISTORY_PAGE_BYTES,
      });
    },
  };
  return { handlers, profile, close: () => eventIndexer.close() };
}
