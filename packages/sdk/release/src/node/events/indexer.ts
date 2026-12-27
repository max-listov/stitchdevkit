import {
  gateFreshnessIndexDir,
  readNodeGateIndex,
} from '../../../../src/gate-freshness-index.ts';
import { appsControlJournal } from '../../apps-control/journal.ts';
import { readFailureJournal } from '../../host-apps/failure-journal.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readObservationJournal } from '../observation/observation-journal.ts';
import {
  cursorOf,
  observationJournalTail,
  roots,
} from '../observation/observation-journal-layout.ts';
import type { NodeReleaseObservationPage } from '../observation/release-contract.ts';
import { watchEventInputs } from './input-watch.ts';
import type {
  AppendNodeEventInput,
  NodeEventJournal,
  NodeEventWatermarks,
} from './journal.ts';
import { indexPauseSource, indexRunSource, type RunEventSource } from './run-sources.ts';

interface NodeEventIndexerOptions {
  readonly journal: NodeEventJournal;
  readonly stateRoot: string;
  readonly runSource: RunEventSource;
  readonly gateIndexDir?: string;
  /** The publication journal; the platform's own (`hostAppsPlatformPaths`) when none is named. */
  readonly publicationRoot?: string;
  readonly readObservations?: (input: {
    after: string | null;
    limit: number;
  }) => Promise<NodeReleaseObservationPage>;
  /** Brings the history of releases up with the journals this pass reads too. */
  readonly followReleases?: () => Promise<unknown>;
  readonly pollIntervalMs?: number;
  readonly now?: () => Date;
}

interface NodeEventIndexer {
  syncNow(): Promise<number>;
  start(): void;
  stop(): void;
  close(): Promise<void>;
}

function setsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function indexFailureSource(
  stateRoot: string,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<number> {
  let highest = watermarks.failureSequence;
  const journal = await readFailureJournal(stateRoot);
  if (journal.status !== 'ok') return highest;
  for (const event of journal.events) {
    if (event.sequence <= highest) continue;
    const selector = `${event.identity.projectId}/${event.identity.deploymentId}/${event.identity.environment}:${event.identity.targetId}`;
    pending.push({
      occurredAt: event.occurredAt,
      section: 'apps',
      kind: event.kind === 'new-invocation' ? 'app.started' : 'app.failed',
      subject: { kind: 'app', id: selector },
      sectionRevision: null,
      data: {
        sequence: event.sequence,
        eventId: event.eventId,
        invocationId: event.invocationId,
        failureKind: event.kind,
        serviceResult: event.serviceResult,
        exitCode: event.exitCode,
        exitStatus: event.exitStatus,
      },
      ref: {
        operation: 'host-app-failure-read',
        input: { target: selector, after: null, limit: 20 },
      },
    });
    highest = event.sequence;
  }
  return highest;
}

/**
 * One `app.control` event per line of the node's application control journal: the request when
 * it is made, and its outcome when it ends, each naming who asked, from where, and what.
 */
async function indexAppsControlSource(
  stateRoot: string,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<number> {
  let highest = watermarks.appsControlSequence;
  const journal = await appsControlJournal(stateRoot).read();
  if (journal.status !== 'ok') return highest;
  for (const record of journal.records) {
    if (record.sequence <= highest) continue;
    pending.push({
      occurredAt: record.at,
      section: 'apps',
      kind: 'app.control',
      subject: {
        kind: 'app',
        id: `${record.target.kind}:${record.target.id}`.slice(0, 256),
      },
      sectionRevision: null,
      data: {
        sequence: record.sequence,
        requestId: record.requestId,
        phase: record.phase,
        action: record.action,
        surface: record.surface,
        target: record.target,
        actor: record.actor,
        origin: record.origin,
        caller: record.caller,
        outcome: record.outcome,
        detail: record.detail,
        durationMs: record.durationMs,
      },
      ref: null,
    });
    highest = record.sequence;
  }
  return highest;
}

async function indexObservationSource(
  readObservations: NodeEventIndexerOptions['readObservations'],
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<string | null> {
  if (!readObservations) return watermarks.observationCursor;
  let cursor = watermarks.observationCursor;
  try {
    const page = await readObservations({ after: cursor, limit: 100 });
    if (page.status !== 'ok') return cursor;
    for (const record of page.records) {
      const eventType = record.event.eventType;
      const subjectId = `${record.identity.projectId}/${record.identity.deploymentId}/${record.identity.environment}`;
      const state = 'state' in record.event.payload ? record.event.payload.state : null;
      pending.push({
        occurredAt: record.event.occurredAt,
        section: 'releases',
        kind: state === 'failed' ? 'release.failed' : 'release.transition',
        subject: { kind: 'release', id: subjectId },
        sectionRevision: null,
        data: {
          eventType,
          cursor: record.cursor,
          projectId: record.identity.projectId,
          deploymentId: record.identity.deploymentId,
          environment: record.identity.environment,
        },
        ref: {
          operation: 'node-release-observation-read',
          input: { after: cursor, limit: 25 },
        },
      });
      cursor = record.cursor;
    }
    return page.nextCursor ?? cursor;
  } catch {
    // tolerates: transient observation index error leaves watermark untouched for retry on next tick.
    return cursor;
  }
}

async function indexGateSource(
  gateDir: string,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<Record<string, string>> {
  try {
    const entries = await readNodeGateIndex(gateDir);
    const nextRecorded: Record<string, string> = { ...watermarks.gateRecorded };
    for (const entry of entries) {
      if (nextRecorded[entry.key] === entry.recordedAt) continue;
      nextRecorded[entry.key] = entry.recordedAt;
      pending.push({
        occurredAt: entry.recordedAt,
        section: 'gate',
        kind: 'gate.finished',
        subject: { kind: 'gate', id: entry.key },
        sectionRevision: null,
        data: {
          projectId: entry.projectId,
          gate: entry.gate,
          verdict: entry.verdict,
          gitSha: entry.gitSha,
        },
      });
    }
    return nextRecorded;
  } catch {
    // tolerates: unreadable gate index leaves gate watermarks unchanged for next scan.
    return watermarks.gateRecorded;
  }
}

/**
 * This machine's publications, from the journal `publication-observe` writes: one
 * `release.transition` in the `releases` section for each transition recorded after the last one
 * indexed, so a publication in flight is seen at each stage and not only when it ends.
 *
 * A journal never indexed, or one whose retention passed the watermark, is joined at its head
 * without events: the snapshot's `releases.publications` is the state, and the stream carries what
 * happens after it. Replayed, the history of one publishing machine was twelve thousand events.
 */
async function indexPublicationSource(
  publicationRoot: string,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<string | null> {
  try {
    if (watermarks.publicationCursor === null)
      return await publicationHead(publicationRoot);
    const page = await readObservationJournal({
      runtimeRoot: publicationRoot,
      afterCursor: watermarks.publicationCursor,
      limit: 100,
    });
    if (page.status === 'expired-cursor') return await publicationHead(publicationRoot);
    if (page.status !== 'ok') return watermarks.publicationCursor;
    let cursor = watermarks.publicationCursor;
    for (const record of page.records) {
      const { payload } = record;
      const text = (key: string) =>
        typeof payload[key] === 'string' ? payload[key] : null;
      pending.push({
        occurredAt: record.occurredAt,
        section: 'releases',
        kind: text('state') === 'failed' ? 'release.failed' : 'release.transition',
        subject: { kind: 'release', id: `publication:${record.invocationId}` },
        sectionRevision: null,
        data: {
          publication: true,
          eventType: record.eventType,
          cursor: record.cursor,
          invocationId: record.invocationId,
          sha: record.sha,
          identity: record.observation,
          version: text('version'),
          stage: text('stage'),
          state: text('state'),
        },
        ref: { operation: 'node-snapshot-read', input: { sections: ['releases'] } },
      });
      cursor = record.cursor;
    }
    return cursor;
  } catch {
    // tolerates: a machine that never published has no journal; an unreadable one keeps its watermark for the next scan.
    return watermarks.publicationCursor;
  }
}

/** The journal's last record, or its start when it holds none, so the first one written is indexed. */
async function publicationHead(publicationRoot: string): Promise<string> {
  const tail = await observationJournalTail(roots(publicationRoot), null);
  return (tail.status === 'ok' ? tail.headCursor : null) ?? cursorOf(0);
}

/**
 * Single-writer source indexer for the resident node read service.
 *
 * Watches node state directories (`failure-events/`, `node-release-observation/`, run admissions,
 * stand pauses, `gate-index/`) and appends lightweight index events with `ref` pointers into
 * `NodeEventJournal`. Persists progress in `watermarks.json` so restarts neither lose nor
 * duplicate already-indexed records.
 */
const ACTIVE_POLL_INTERVAL_MS = 2_000;
const IDLE_POLL_INTERVAL_MS = 10_000;

export function createNodeEventIndexer(
  options: NodeEventIndexerOptions,
): NodeEventIndexer {
  const now = options.now ?? (() => new Date());
  const activePollMs = options.pollIntervalMs ?? ACTIVE_POLL_INTERVAL_MS;
  const idlePollMs = options.pollIntervalMs ?? IDLE_POLL_INTERVAL_MS;
  const gateDir = options.gateIndexDir ?? gateFreshnessIndexDir(options.stateRoot);
  const publicationRoot =
    options.publicationRoot ?? hostAppsPlatformPaths({}).publicationRoot;
  let running = false;
  let hasLiveActivity = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inputs: ReturnType<typeof watchEventInputs> | undefined;
  let inFlight: Promise<number> | null = null;

  async function runSync(): Promise<number> {
    const watermarks = await options.journal.readWatermarks();
    const pending: AppendNodeEventInput[] = [];

    const failureSequence = await indexFailureSource(
      options.stateRoot,
      watermarks,
      pending,
    );
    const appsControlSequence = await indexAppsControlSource(
      options.stateRoot,
      watermarks,
      pending,
    );
    const observationCursor = await indexObservationSource(
      options.readObservations,
      watermarks,
      pending,
    );
    const { activeRunIds, queuedRunIds, runArrivalCursor } = await indexRunSource(
      options.runSource,
      now,
      watermarks,
      pending,
      (root) => inputs?.followQueue(root),
    );
    const pausedUnits = await indexPauseSource(
      options.runSource,
      now,
      watermarks,
      pending,
    );
    const gateRecorded = await indexGateSource(gateDir, watermarks, pending);
    const publicationCursor = await indexPublicationSource(
      publicationRoot,
      watermarks,
      pending,
    );

    for (const item of pending) {
      await options.journal.append(item);
    }
    await options.followReleases?.();

    const changed =
      pending.length > 0 ||
      failureSequence !== watermarks.failureSequence ||
      appsControlSequence !== watermarks.appsControlSequence ||
      observationCursor !== watermarks.observationCursor ||
      !setsEqual(activeRunIds, watermarks.activeRunIds) ||
      !setsEqual(queuedRunIds, watermarks.queuedRunIds) ||
      runArrivalCursor !== watermarks.runArrivalCursor ||
      !setsEqual(pausedUnits, watermarks.pausedUnits) ||
      JSON.stringify(gateRecorded) !== JSON.stringify(watermarks.gateRecorded) ||
      publicationCursor !== watermarks.publicationCursor;

    if (changed) {
      await options.journal.writeWatermarks({
        failureSequence,
        appsControlSequence,
        observationCursor,
        activeRunIds,
        queuedRunIds,
        runArrivalCursor,
        pausedUnits,
        gateRecorded,
        publicationCursor,
        sectionRevisions: watermarks.sectionRevisions,
        updatedAt: now().toISOString(),
      });
    }
    hasLiveActivity =
      activeRunIds.length > 0 || queuedRunIds.length > 0 || pausedUnits.length > 0;
    return pending.length;
  }

  const scheduleNext = () => {
    if (!running) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const delay = hasLiveActivity ? activePollMs : idlePollMs;
    timer = setTimeout(() => {
      timer = null;
      triggerBackgroundSync();
    }, delay);
    timer.unref?.();
  };

  const syncNow = (): Promise<number> => {
    if (inFlight !== null) return inFlight;
    const promise = runSync().finally(() => {
      inFlight = null;
      if (running) scheduleNext();
    });
    inFlight = promise;
    return promise;
  };

  const triggerBackgroundSync = () => {
    if (!running) return;
    // tolerates: background watch or poll tick retries cleanly on the next event or timer cycle.
    void syncNow().catch(() => {
      if (running) scheduleNext();
    });
  };

  const stop = () => {
    running = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    inputs?.close();
    inputs = undefined;
  };

  return {
    syncNow,
    start() {
      if (running) return;
      running = true;
      inputs = watchEventInputs({
        stateRoot: options.stateRoot,
        gateDir,
        publicationRoot,
        onChange: triggerBackgroundSync,
      });
      scheduleNext();
    },
    stop,
    async close() {
      stop();
      // tolerates: a background sync in flight at shutdown may fail on aborted readers; close only awaits settlement.
      await inFlight?.catch(() => undefined);
    },
  };
}
