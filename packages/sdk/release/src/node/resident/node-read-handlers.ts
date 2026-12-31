import path from 'node:path';
import { devkitVersion } from '../../../../src/devkit-version.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { loadOnDemand } from '../../../../src/load-on-demand.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { HostAppsSystemdObservation } from '../../host-apps/driver-contract.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { createHostAppsPresentationAssetReader } from '../../host-apps/presentation.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { createDefaultHostAppsDriver } from '../../host-apps/systemd-driver.ts';
import { FAILURE_NOTES_CHANGED_FILE } from '../../release-history/failure-notes.ts';
import {
  createReleaseHistoryFollower,
  followingAloud,
} from '../../release-history/follow.ts';
import { readNodeReleases } from '../../release-history/read.ts';
import { releaseLogsOf } from '../../release-history/release-logs.ts';
import { settleOpenReleases, settleReleasesWhile } from '../../release-history/settle.ts';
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
import { createNodeReleaseLifecycleBinding } from '../release/lifecycle-notifier.ts';
import { readLiveLogTakingIn } from '../release/live-log-read.ts';
import { keepOtherReleases } from '../release/other-release-histories.ts';
import { type ReleaseNewsTeller, startReleaseNews } from '../release/release-news.ts';
import { readNodeRoutes } from '../route/routes-read.ts';
import { readNodeRouteLogs } from '../route-logs/route-logs-read.ts';
import { assembleNodeSnapshot } from '../snapshot/assemble.ts';
import { readUnitBootStartsFromObservations } from '../snapshot/host-units.ts';
import { createScopedHostAppsDriver } from '../snapshot/scoped-systemd-observations.ts';
import type { ResidentNodeReadHandlers } from './node-read-dispatch.ts';

/** What a page of releases may weigh: the wire carries a megabyte, and the envelope escapes the text again. */
const RELEASE_HISTORY_PAGE_BYTES = 384 * 1024;

/** The same work asked for while it is done is done once more after it, never twice at a time. */
function oneAtATime<T>(work: () => Promise<T>): () => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  let waiting: Promise<T> | null = null;
  return () => {
    waiting ??= last.then(() => {
      waiting = null;
      const done = work();
      // tolerates: whoever asked for this work hears of its failure; the next one only waits for its end.
      last = done.catch(() => undefined);
      return done;
    });
    return waiting;
  };
}

/** Tell the topic of the node about its releases, on a node whose profile names one and how to reach it. */
async function tellReleases(input: {
  profile: HostAppsProfile;
  history: string;
  observationStateRoot: string;
  publicationRoot: string;
  follow: () => Promise<unknown>;
  deployments: () => Promise<readonly { readonly runtimeRoot: string }[]>;
}): Promise<ReleaseNewsTeller | null> {
  const { profile, publicationRoot } = input;
  const binding = createNodeReleaseLifecycleBinding(profile);
  if (binding.topic === undefined || binding.newsNotifier === undefined) {
    await binding.close();
    return null;
  }
  const news = await startReleaseNews({
    node: profile.nodeId,
    topic: binding.topic,
    history: input.history,
    notify: binding.newsNotifier,
    follow: input.follow,
    journals: async () => [
      publicationRoot,
      ...(await input.deployments()).map(({ runtimeRoot }) => runtimeRoot),
    ],
    indexes: [
      path.join(input.observationStateRoot, 'index.json'),
      path.join(input.history, FAILURE_NOTES_CHANGED_FILE),
    ],
  });
  return {
    failed: news.failed,
    close: async () => {
      await Promise.all([news.close(), binding.close()]);
    },
  };
}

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
  /** One slice of an application's log, for a reader who follows it. */
  logSlice: Awaited<ReturnType<typeof createInstalledHostAppsOperator>>['logSlice'];
  /** Ends when the node can no longer notice its releases. */
  newsFailed: Promise<Error>;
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
  const { publicationRoot } = hostAppsPlatformPaths({});
  const deployments = async () =>
    Object.values((await exporter.readIndexState()).state.checkpoints);
  const follow = oneAtATime(
    createReleaseHistoryFollower({ root: releaseHistory, publicationRoot, deployments })
      .follow,
  );
  const followReleases = followingAloud({ follow });
  const eventIndexer = createNodeEventIndexer({
    journal: eventJournal,
    stateRoot: profile.stateRoot,
    runSource: selection,
    readObservations: (req) => exporter.reconcileAndRead(req, lifetime),
    followReleases,
    journals: async () => {
      const { deployments: declared } = await readHostAppsCatalog(catalogFile);
      return declared.map(({ runtimeRoot }) => runtimeRoot);
    },
  });
  eventIndexer.start();
  /* On Linux the pass is `node-abandoned-runs`: this service may not write where ssh keeps its connection. */
  if (process.platform === 'darwin')
    settleReleasesWhile(lifetime, () => settleOpenReleases({ root: releaseHistory }));
  await keepOtherReleases(lifetime, releaseHistory);
  const news = await tellReleases({
    profile,
    history: releaseHistory,
    observationStateRoot,
    publicationRoot,
    follow,
    deployments,
  });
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
    liveLog: (request) =>
      readLiveLogTakingIn({
        request,
        read: (asked) => exporter.readLiveLog(asked, lifetime),
        takeIn: () => exporter.reconcile(lifetime),
      }),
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
      const page = await readNodeReleases(request, releaseHistory, {
        maxBytes: RELEASE_HISTORY_PAGE_BYTES,
      });
      const [asked] = request.id === undefined ? [] : page.releases;
      if (asked?.kind === 'deployment' && asked.node === null) {
        const { state } = await exporter.readIndexState();
        page.releases = [{ ...asked, logs: releaseLogsOf(state, asked) }];
      }
      const { packages, project, texts } = request;
      const of = {
        history: releaseHistory,
        ...(project === undefined ? {} : { project }),
      };
      // load-on-demand: both read projects, and most nodes keep no checkout and are never asked.
      if (request.upcoming === true) {
        const { readUpcomingReleases } = await loadOnDemand(
          () => import('../../release-history/upcoming.ts'),
        );
        page.upcoming = await readUpcomingReleases({
          ...of,
          ...(texts === undefined ? {} : { texts }),
        });
      }
      if (packages !== undefined) {
        // load-on-demand: as above.
        const { readPackageUses } = await loadOnDemand(
          () => import('../../release-history/package-uses.ts'),
        );
        page.packages = await readPackageUses({ ...of, packages });
      }
      return page;
    },
  };
  return {
    handlers,
    profile,
    logSlice: operator.logSlice,
    newsFailed: news?.failed ?? new Promise<Error>(() => {}),
    close: async () => {
      await news?.close();
      await eventIndexer.close();
    },
  };
}
