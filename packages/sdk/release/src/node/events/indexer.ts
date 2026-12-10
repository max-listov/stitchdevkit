import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';
import {
  gateFreshnessIndexDir,
  readNodeGateIndex,
} from '../../../../src/gate-freshness-index.ts';
import { readJournal as readFailureJournal } from '../../host-apps/failure-journal.ts';
import { readNodeMemoryPauses } from '../../run/node-memory-pauses.ts';
import { readNodeQueue } from '../../run/node-queue.ts';
import type { NodeReleaseObservationPage } from '../observation/release-contract.ts';
import type {
  AppendNodeEventInput,
  NodeEventJournal,
  NodeEventWatermarks,
} from './journal.ts';

export interface NodeEventIndexerOptions {
  readonly journal: NodeEventJournal;
  readonly stateRoot: string;
  readonly profileFile?: string;
  readonly gateIndexDir?: string;
  readonly readObservations?: (input: {
    after: string | null;
    limit: number;
  }) => Promise<NodeReleaseObservationPage>;
  readonly pollIntervalMs?: number;
  readonly now?: () => Date;
}

export interface NodeEventIndexer {
  syncNow(): Promise<number>;
  start(): void;
  stop(): void;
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
      const failed =
        eventType === 'release.lifecycle/v1' &&
        'outcome' in record.event.payload &&
        record.event.payload.outcome === 'failed';
      pending.push({
        occurredAt: record.event.occurredAt,
        section: 'releases',
        kind: failed ? 'release.failed' : 'release.transition',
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

async function indexRunSource(
  profileFile: string | undefined,
  now: () => Date,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<{ activeRunIds: string[]; queuedRunIds: string[] }> {
  if (!profileFile) {
    return {
      activeRunIds: watermarks.activeRunIds,
      queuedRunIds: watermarks.queuedRunIds,
    };
  }
  try {
    const queue = await readNodeQueue({ profileFile, now });
    if (queue.status !== 'ok') {
      return {
        activeRunIds: watermarks.activeRunIds,
        queuedRunIds: watermarks.queuedRunIds,
      };
    }
    const prevActive = new Set(watermarks.activeRunIds);
    const prevQueued = new Set(watermarks.queuedRunIds);
    const nextActive = queue.holders.map((holder) => holder.id).sort();
    const nextQueued = queue.waiters
      .map((waiter) => `${waiter.pid}:${waiter.waitingSince}`)
      .sort();
    const nextActiveSet = new Set(nextActive);
    const timestamp = now().toISOString();

    for (const waiter of queue.waiters) {
      const waiterId = `${waiter.pid}:${waiter.waitingSince}`;
      if (!prevQueued.has(waiterId)) {
        pending.push({
          occurredAt: timestamp,
          section: 'runs',
          kind: 'run.queued',
          subject: { kind: 'run', id: waiterId },
          sectionRevision: null,
          data: { label: waiter.label, kind: waiter.kind, pid: waiter.pid },
        });
      }
    }
    for (const holder of queue.holders) {
      if (!prevActive.has(holder.id)) {
        pending.push({
          occurredAt: timestamp,
          section: 'runs',
          kind: 'run.started',
          subject: { kind: 'run', id: holder.id },
          sectionRevision: null,
          data: {
            label: holder.label,
            kind: holder.kind,
            memoryMb: holder.memoryMb,
            pid: holder.pid,
          },
        });
      }
    }
    for (const oldId of prevActive) {
      if (!nextActiveSet.has(oldId)) {
        pending.push({
          occurredAt: timestamp,
          section: 'runs',
          kind: 'run.finished',
          subject: { kind: 'run', id: oldId },
          sectionRevision: null,
          data: { id: oldId },
        });
      }
    }
    return { activeRunIds: nextActive, queuedRunIds: nextQueued };
  } catch {
    // tolerates: unreadable run admissions keeps previous watermarks until queue files stabilize.
    return {
      activeRunIds: watermarks.activeRunIds,
      queuedRunIds: watermarks.queuedRunIds,
    };
  }
}

async function indexPauseSource(
  profileFile: string | undefined,
  now: () => Date,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
): Promise<string[]> {
  if (!profileFile) return watermarks.pausedUnits;
  try {
    const pauses = await readNodeMemoryPauses({ profileFile, now });
    if (pauses.status !== 'ok') return watermarks.pausedUnits;
    const activeUnits = [
      ...new Set(
        pauses.pauses
          .filter((entry) => entry.state === 'active')
          .flatMap((entry) => entry.stands),
      ),
    ].sort();
    const prevSet = new Set(watermarks.pausedUnits);
    const nextSet = new Set(activeUnits);
    const timestamp = now().toISOString();
    for (const unit of activeUnits) {
      if (!prevSet.has(unit)) {
        pending.push({
          occurredAt: timestamp,
          section: 'memory',
          kind: 'memory.paused',
          subject: { kind: 'unit', id: unit },
          sectionRevision: null,
          data: { unit },
        });
      }
    }
    for (const unit of watermarks.pausedUnits) {
      if (!nextSet.has(unit)) {
        pending.push({
          occurredAt: timestamp,
          section: 'memory',
          kind: 'memory.resumed',
          subject: { kind: 'unit', id: unit },
          sectionRevision: null,
          data: { unit },
        });
      }
    }
    return activeUnits;
  } catch {
    // tolerates: unreadable pause state leaves pause watermarks unchanged for next scan.
    return watermarks.pausedUnits;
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
 * Single-writer source indexer for the resident node read service.
 *
 * Watches node state directories (`failure-events/`, `node-release-observation/`, run admissions,
 * stand pauses, `gate-index/`) and appends lightweight index events with `ref` pointers into
 * `NodeEventJournal`. Persists progress in `watermarks.json` so restarts neither lose nor
 * duplicate already-indexed records.
 */
export function createNodeEventIndexer(
  options: NodeEventIndexerOptions,
): NodeEventIndexer {
  const now = options.now ?? (() => new Date());
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const gateDir = options.gateIndexDir ?? gateFreshnessIndexDir(options.stateRoot);
  let running = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const watchers: FSWatcher[] = [];
  let inFlight: Promise<number> | null = null;

  async function runSync(): Promise<number> {
    const watermarks = await options.journal.readWatermarks();
    const pending: AppendNodeEventInput[] = [];

    const failureSequence = await indexFailureSource(
      options.stateRoot,
      watermarks,
      pending,
    );
    const observationCursor = await indexObservationSource(
      options.readObservations,
      watermarks,
      pending,
    );
    const { activeRunIds, queuedRunIds } = await indexRunSource(
      options.profileFile,
      now,
      watermarks,
      pending,
    );
    const pausedUnits = await indexPauseSource(
      options.profileFile,
      now,
      watermarks,
      pending,
    );
    const gateRecorded = await indexGateSource(gateDir, watermarks, pending);

    for (const item of pending) {
      await options.journal.append(item);
    }

    const changed =
      pending.length > 0 ||
      failureSequence !== watermarks.failureSequence ||
      observationCursor !== watermarks.observationCursor ||
      !setsEqual(activeRunIds, watermarks.activeRunIds) ||
      !setsEqual(queuedRunIds, watermarks.queuedRunIds) ||
      !setsEqual(pausedUnits, watermarks.pausedUnits) ||
      JSON.stringify(gateRecorded) !== JSON.stringify(watermarks.gateRecorded);

    if (changed) {
      await options.journal.writeWatermarks({
        failureSequence,
        observationCursor,
        activeRunIds,
        queuedRunIds,
        pausedUnits,
        gateRecorded,
        sectionRevisions: watermarks.sectionRevisions,
        updatedAt: now().toISOString(),
      });
    }
    return pending.length;
  }

  const syncNow = (): Promise<number> => {
    if (inFlight !== null) return inFlight;
    const promise = runSync().finally(() => {
      inFlight = null;
    });
    inFlight = promise;
    return promise;
  };

  const triggerBackgroundSync = () => {
    if (!running) return;
    // tolerates: background watch or poll tick retries cleanly on the next event or timer cycle.
    void syncNow().catch(() => undefined);
  };

  function watchDirectory(dir: string): void {
    try {
      const watcher = watch(dir, { persistent: false }, triggerBackgroundSync);
      watcher.on('error', () => undefined);
      watchers.push(watcher);
    } catch {
      // tolerates: absent or non-watchable directory falls back to periodic polling.
    }
  }

  return {
    syncNow,
    start() {
      if (running) return;
      running = true;
      watchDirectory(options.stateRoot);
      watchDirectory(path.join(options.stateRoot, 'failure-events'));
      watchDirectory(gateDir);
      watchDirectory(
        path.join(path.dirname(options.stateRoot), 'node-release-observation'),
      );
      timer = setInterval(triggerBackgroundSync, pollIntervalMs);
      timer.unref?.();
    },
    stop() {
      running = false;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      while (watchers.length > 0) {
        const watcher = watchers.pop();
        try {
          watcher?.close();
        } catch {
          // tolerates: watcher already closed during shutdown.
        }
      }
    },
  };
}
