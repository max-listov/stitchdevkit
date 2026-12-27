import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { releasesOfAnotherIdentity } from '../release/sealed-identity.ts';
import { inspectNodeRuntimes } from '../runtime/node-runtime-inventory.ts';
import { readHostUptimeSeconds } from '../system/boot-clock.ts';
import { memoizedEffectiveNginx } from '../traffic-switch/node-nginx-routes.ts';
import {
  type NodeSwitchRoutes,
  readNodeSwitchRoutes,
} from '../traffic-switch/node-routes.ts';
import {
  DEFAULT_HOST_APPS_CATALOG_FILE,
  readHostAppsCatalog,
  withHostAppsCatalogLock,
} from './catalog.ts';
import type { HostAppsEvent, HostAppsReconcileTrafficSwitch } from './contract-events.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import { createHostAppsEventJournal } from './event-journal.ts';
import {
  createHostAppFailureEvents,
  syncHostAppFailureEventBindings,
} from './failure-events.ts';
import {
  executeHostAppsIdentityCutover,
  previewHostAppsIdentityCutover,
} from './identity-cutover.ts';
import type {
  HostAppsIdentityCutoverExecuteRequest,
  HostAppsIdentityCutoverRequest,
} from './identity-cutover-contract.ts';
import { createHostAppsLogCursorStore } from './log-cursors.ts';
import { createHostAppsLogReader } from './logs.ts';
import type { HostAppsOwnership } from './ownership.ts';
import { readHostAppsPresentations } from './presentation.ts';
import {
  type HostAppsReadOptions,
  type HostAppsSleep,
  waitForHostAppsRead,
} from './read-options.ts';
import { createHostAppsReadiness } from './readiness.ts';
import { createHostAppsReconciler } from './reconcile.ts';
import { reconcileNodeTrafficSwitch } from './reconcile-switch.ts';
import { createHostAppsReleaseController } from './release-control.ts';
import { createHostAppsRestarter } from './restart.ts';
import { createHostAppsCpuSampler, matchingRows } from './row-projection.ts';
import { createHostAppsSnapshotReader } from './snapshot.ts';
import { createDefaultHostAppsDriver } from './systemd-driver.ts';

export function createHostAppsOperator(input: {
  catalogFile?: string;
  eventsFile?: string;
  driver?: HostAppsDriver;
  now?: () => Date;
  nowMs?: () => number;
  sleep?: HostAppsSleep;
  readUptimeSeconds?: () => Promise<number>;
  cpuNowMs?: () => number;
  cpuMaxSampleIntervalMs?: number;
  /**
   * Certificate states the caller already read, projected into the snapshot.
   *
   * Reading them here would mean this operator shelling out to openssl on every
   * snapshot; it is given what somebody already looked up instead, and reports
   * nothing when nobody did.
   */
  certificates?: HostAppsOwnership['certificates'];
  failureEvents?: ReturnType<typeof createHostAppFailureEvents>;
  syncFailureEventBindings?: () => Promise<void>;
  /**
   * What the node's traffic switch does with the routes, read once per snapshot. The node's own
   * catalog reads the node's switch; another catalog is not the node's, and its rows say nothing
   * of their traffic unless one is given.
   */
  trafficRoutes?: () => Promise<NodeSwitchRoutes>;
  /** Optional traffic-switch reconciler; wired automatically for the node's own catalog. */
  reconcileTrafficSwitch?: Parameters<
    typeof createHostAppsReconciler
  >[0]['reconcileTrafficSwitch'];
}) {
  const catalogFile = path.resolve(input.catalogFile ?? DEFAULT_HOST_APPS_CATALOG_FILE);
  const eventsFile = path.resolve(
    input.eventsFile ?? path.join(path.dirname(catalogFile), 'events.jsonl'),
  );
  const reconcileReceiptFile = path.join(
    path.dirname(catalogFile),
    'last-reconcile.json',
  );
  const pendingRestartsFile = path.join(
    path.dirname(catalogFile),
    'pending-restarts.json',
  );
  const logCursorStore = createHostAppsLogCursorStore({
    directory: path.join(path.dirname(catalogFile), 'log-cursors'),
    now: input.now ?? (() => new Date()),
  });
  const failureEvents =
    input.failureEvents ??
    createHostAppFailureEvents({
      catalogFile,
      stateRoot: path.dirname(catalogFile),
      now: input.now,
    });
  const syncFailureEventBindings =
    input.syncFailureEventBindings ??
    (catalogFile === path.resolve(DEFAULT_HOST_APPS_CATALOG_FILE)
      ? () => syncHostAppFailureEventBindings({ catalogFile })
      : async () => undefined);
  const driver = input.driver ?? createDefaultHostAppsDriver();
  const now = input.now ?? (() => new Date());
  const nowMs = input.nowMs ?? (() => performance.now());
  const sleep = input.sleep ?? waitForHostAppsRead;
  const readUptimeSeconds = input.readUptimeSeconds ?? readHostUptimeSeconds;
  const { waitForReadiness } = createHostAppsReadiness({ driver, now, nowMs, sleep });
  const { logSlice, logs } = createHostAppsLogReader({
    catalogFile,
    logCursorStore,
    driver,
    now,
  });
  const defaultReconcileTrafficSwitch =
    catalogFile === path.resolve(DEFAULT_HOST_APPS_CATALOG_FILE)
      ? async (reconcileInput: {
          readonly catalog: Parameters<typeof reconcileNodeTrafficSwitch>[0]['catalog'];
          readonly targets: Parameters<typeof reconcileNodeTrafficSwitch>[0]['targets'];
        }): Promise<HostAppsReconcileTrafficSwitch> => {
          let surface: Awaited<ReturnType<typeof installedRouteSurface>> | null = null;
          try {
            surface = await installedRouteSurface();
          } catch {
            // tolerates: unreadable route surface still allows policy + switch inspection.
            surface = null;
          }
          return reconcileNodeTrafficSwitch({
            stateRoot: path.dirname(catalogFile),
            catalog: reconcileInput.catalog,
            targets: reconcileInput.targets,
            includeRoot: surface?.ownership.includeRoot ?? null,
            ...(surface?.ownership.domainPolicies
              ? { domainPolicies: surface.ownership.domainPolicies }
              : {}),
            ...(surface
              ? {
                  effectiveNginx: memoizedEffectiveNginx(() =>
                    surface.driver.effectiveConfig(),
                  ),
                }
              : {}),
          });
        }
      : undefined;
  const reconcile = createHostAppsReconciler({
    catalogFile,
    receiptFile: reconcileReceiptFile,
    driver,
    now,
    syncFailureEventBindings,
    waitForReadiness,
    ...(input.reconcileTrafficSwitch
      ? { reconcileTrafficSwitch: input.reconcileTrafficSwitch }
      : defaultReconcileTrafficSwitch
        ? { reconcileTrafficSwitch: defaultReconcileTrafficSwitch }
        : {}),
  });
  const snapshot = createHostAppsSnapshotReader({
    catalogFile,
    now,
    driver,
    readUptimeSeconds,
    cpu: createHostAppsCpuSampler({
      nowMs: input.cpuNowMs ?? (() => performance.now()),
      maxSampleIntervalMs: input.cpuMaxSampleIntervalMs ?? 10_000,
    }),
    certificates: input.certificates,
    ...(input.trafficRoutes
      ? { trafficRoutes: input.trafficRoutes }
      : catalogFile === path.resolve(DEFAULT_HOST_APPS_CATALOG_FILE)
        ? {
            trafficRoutes: async () => {
              let surface: Awaited<ReturnType<typeof installedRouteSurface>>;
              try {
                surface = await installedRouteSurface();
              } catch (error) {
                return {
                  status: 'unavailable',
                  reason: 'routes-unreadable',
                  detail: error instanceof Error ? error.message : String(error),
                };
              }
              return readNodeSwitchRoutes({
                stateRoot: path.dirname(catalogFile),
                includeRoot: surface.ownership.includeRoot,
                ...(surface.ownership.domainPolicies
                  ? { domainPolicies: surface.ownership.domainPolicies }
                  : {}),
                effectiveNginx: memoizedEffectiveNginx(() =>
                  surface.driver.effectiveConfig(),
                ),
              });
            },
          }
        : {}),
  });

  const {
    appendEvent,
    appendCancelledEvent,
    readRecentEvents,
    readPendingRestartIntents,
    writePendingRestartIntents,
    updatePendingRestart,
  } = createHostAppsEventJournal({ eventsFile, pendingRestartsFile, now });

  async function pendingRestartIntents(): Promise<string[]> {
    return withHostAppsCatalogLock(catalogFile, async () => {
      const current = new Set(await readPendingRestartIntents());
      if (current.size === 0) return [];
      const evidence = await eventEvidence(undefined, 10_000);
      if (evidence.status === 'corrupt') return [...current].sort();
      for (const event of evidence.events) {
        if (event.phase === 'succeeded' || event.phase === 'failed') {
          current.delete(event.invocationId);
        }
      }
      const reconciled = [...current].sort();
      if (reconciled.length !== (await readPendingRestartIntents()).length) {
        await writePendingRestartIntents(reconciled);
      }
      return reconciled;
    });
  }

  const restart = createHostAppsRestarter({
    catalogFile,
    now,
    driver,
    snapshot,
    waitForReadiness,
    events: { appendEvent, appendCancelledEvent, updatePendingRestart },
  });
  const { stopTarget, startTarget } = createHostAppsReleaseController({
    catalogFile,
    driver,
    now,
    snapshot,
    waitForReadiness,
  });

  async function eventEvidence(
    target?: string,
    limit = 100,
  ): Promise<{ status: 'ok' | 'corrupt'; events: HostAppsEvent[] }> {
    const recent = await readRecentEvents(limit);
    if (!recent) return { status: 'ok', events: [] };
    const { events: parsed, corrupt } = recent;
    if (!target) return { status: corrupt ? 'corrupt' : 'ok', events: parsed };
    const current = await snapshot();
    const matches = matchingRows(current.rows, target);
    if (matches.length !== 1) return { status: corrupt ? 'corrupt' : 'ok', events: [] };
    const matched = matches[0];
    if (!matched) return { status: corrupt ? 'corrupt' : 'ok', events: [] };
    return {
      status: corrupt ? 'corrupt' : 'ok',
      events: parsed.filter(
        (event) => canonicalJson(event.identity) === canonicalJson(matched.identity),
      ),
    };
  }

  async function events(target?: string, limit = 100): Promise<HostAppsEvent[]> {
    return (await eventEvidence(target, limit)).events;
  }

  const identityCutoverPreview = (request: HostAppsIdentityCutoverRequest) =>
    previewHostAppsIdentityCutover({
      stateRoot: path.dirname(catalogFile),
      catalogFile,
      request,
      now,
    });

  const identityCutoverExecute = (request: HostAppsIdentityCutoverExecuteRequest) =>
    executeHostAppsIdentityCutover({
      stateRoot: path.dirname(catalogFile),
      catalogFile,
      request,
      now,
    });

  return {
    snapshot,
    restart,
    stopTarget,
    startTarget,
    events,
    eventEvidence,
    pendingRestartIntents,
    logs,
    logSlice,
    async failureEventSlice(
      target: string,
      limit = 100,
      cursor?: string,
      options: HostAppsReadOptions = {},
    ) {
      options.signal?.throwIfAborted();
      const result = await failureEvents.readSlice(target, limit, cursor);
      options.signal?.throwIfAborted();
      return result;
    },
    reconcile,
    identityCutoverPreview,
    identityCutoverExecute,
    releasesOfAnotherIdentity: async () =>
      releasesOfAnotherIdentity(await readHostAppsCatalog(catalogFile)),
    nodeRuntimes: () => inspectNodeRuntimes(path.dirname(catalogFile)),
    presentations: () => readHostAppsPresentations(catalogFile),
  };
}
