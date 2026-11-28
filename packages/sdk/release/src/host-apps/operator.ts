import path from 'node:path';
import { canonicalJson } from '../../../src/index.ts';
import { releasesOfAnotherIdentity } from '../release/sealed-identity.ts';
import { readHostUptimeSeconds } from '../system/boot-clock.ts';
import {
  DEFAULT_HOST_APPS_CATALOG_FILE,
  readHostAppsCatalog,
  withHostAppsCatalogLock,
} from './catalog.ts';
import type { HostAppsEvent } from './contract-events.ts';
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
import type { HostAppsPm2Controller, HostAppsPm2Observer } from './pm2/contract.ts';
import { readHostAppsPresentations } from './presentation.ts';
import {
  type HostAppsReadOptions,
  type HostAppsSleep,
  waitForHostAppsRead,
} from './read-options.ts';
import { createHostAppsReadiness } from './readiness.ts';
import { createHostAppsReconciler } from './reconcile.ts';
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
  /** Present when this node also hosts deployments it does not supervise. */
  pm2Observer?: HostAppsPm2Observer;
  /** Present only when the declared PM2 adapter is allowed to mutate its targets. */
  pm2Controller?: HostAppsPm2Controller;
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
}) {
  const pm2Observer = input.pm2Observer;
  const pm2Controller = input.pm2Controller;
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
  });
  const reconcile = createHostAppsReconciler({
    catalogFile,
    receiptFile: reconcileReceiptFile,
    driver,
    now,
    syncFailureEventBindings,
    waitForReadiness,
  });
  const snapshot = createHostAppsSnapshotReader({
    catalogFile,
    now,
    driver,
    pm2Observer,
    readUptimeSeconds,
    cpu: createHostAppsCpuSampler({
      nowMs: input.cpuNowMs ?? (() => performance.now()),
      maxSampleIntervalMs: input.cpuMaxSampleIntervalMs ?? 10_000,
    }),
    certificates: input.certificates,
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
    pm2Controller,
    snapshot,
    waitForReadiness,
    events: { appendEvent, appendCancelledEvent, updatePendingRestart },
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
    presentations: () => readHostAppsPresentations(catalogFile),
  };
}
