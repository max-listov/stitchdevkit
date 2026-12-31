import { readNodeMemoryPauses } from '../../run/node-memory-pauses.ts';
import { readResolvedNodeQueue } from '../../run/node-queue.ts';
import { readRecentRunArrivals } from '../../run/queue-arrivals.ts';
import { resolveNodeQueueState } from '../run-policy.ts';
import type { AppendNodeEventInput, NodeEventWatermarks } from './journal.ts';

/**
 * A null source disables these readers. An empty selection uses the installed node's
 * policy discovery, including its account queue. An explicit file confines discovery
 * to its own directory, even when it names the installed profile.
 */
export type RunEventSource = { readonly profileFile?: string } | null;

/** Told of a source that could not be read: nothing will wake the indexer for it, so a pass is owed. */
export type Missed = () => void;

/** Where a reader of a run event reads the runs: the snapshot's own section. */
const RUNS_REF: AppendNodeEventInput['ref'] = {
  operation: 'node-snapshot-read',
  input: { sections: ['runs'] },
};

type RunMarks = Pick<
  NodeEventWatermarks,
  'activeRunIds' | 'queuedRunIds' | 'runArrivalCursor'
>;

export async function indexRunSource(
  source: RunEventSource,
  now: () => Date,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
  followQueue: (root: string) => void,
  missed: Missed,
): Promise<RunMarks> {
  if (source === null) return { activeRunIds: [], queuedRunIds: [] };
  try {
    const node = await resolveNodeQueueState(source.profileFile);
    if (!node) return watermarks;
    followQueue(node.stateRoot);
    // Read arrivals first. Anything already visible there must be present in the
    // subsequent snapshot or have left. A concurrent arrival can appear in the
    // snapshot first, so keep the previous active and queued ids for deduplication.
    // tolerates: a damaged observation file must not suppress live queue changes.
    const arrivals = await readRecentRunArrivals(node.stateRoot).catch(() => null);
    const timestamp = now().toISOString();
    const queue = await readResolvedNodeQueue(node, timestamp, { now });
    if (queue.status !== 'ok') {
      missed();
      return watermarks;
    }
    const active = new Set(watermarks.activeRunIds);
    const queued = new Set(watermarks.queuedRunIds);
    const nextActive = new Set(queue.holders.map((holder) => holder.id));
    const nextQueued: string[] = [];
    const publish = (
      kind: 'run.started' | 'run.queued' | 'run.finished',
      id: string,
      occurredAt: string,
      data: Record<string, unknown>,
    ) => {
      pending.push({
        occurredAt,
        section: 'runs',
        kind,
        subject: { kind: 'run', id },
        sectionRevision: null,
        data,
        ref: RUNS_REF,
      });
    };
    /* A run holds a place under its admission id; one that waits has none, so it is known by its process. */
    const arrival = (item: {
      admissionId: string | null;
      pid: number;
      occurredAt: string;
      label: string;
      kind: string | null;
      memoryMb?: number | null;
    }) => {
      const { admissionId, pid, occurredAt, label, kind } = item;
      const id = admissionId ?? `${pid}:${occurredAt}`;
      const seen = admissionId === null ? queued : active;
      if (!seen.has(id)) {
        seen.add(id);
        if (admissionId !== null)
          publish('run.started', id, occurredAt, {
            pid,
            label,
            kind,
            memoryMb: item.memoryMb ?? null,
          });
        else publish('run.queued', id, occurredAt, { pid, label, kind });
      }
      return id;
    };
    let runArrivalCursor = watermarks.runArrivalCursor;
    if (arrivals !== null) {
      // On first observation the snapshot supplies the baseline. Do not replay old runs.
      const offset =
        runArrivalCursor === undefined
          ? arrivals.length
          : arrivals.findIndex((item) => item.token === runArrivalCursor) + 1;
      for (const item of arrivals.slice(offset)) {
        arrival({ ...item, admissionId: item.type === 'started' ? item.token : null });
      }
      runArrivalCursor = arrivals.at(-1)?.token ?? null;
    }
    for (const waiter of queue.waiters) {
      nextQueued.push(
        arrival({ ...waiter, admissionId: null, occurredAt: waiter.waitingSince }),
      );
    }
    for (const holder of queue.holders) {
      arrival({ ...holder, admissionId: holder.id, occurredAt: holder.admittedAt });
    }
    for (const id of active) {
      if (!nextActive.has(id)) publish('run.finished', id, timestamp, { id });
    }
    return {
      activeRunIds: [...nextActive].sort(),
      queuedRunIds: nextQueued.sort(),
      runArrivalCursor,
    };
  } catch {
    // tolerates: unreadable run admissions keep previous watermarks until queue files stabilize.
    missed();
    return watermarks;
  }
}

export async function indexPauseSource(
  source: RunEventSource,
  now: () => Date,
  watermarks: NodeEventWatermarks,
  pending: AppendNodeEventInput[],
  missed: Missed,
): Promise<string[]> {
  try {
    if (source === null) return [];
    const pauses = await readNodeMemoryPauses({
      ...source,
      now,
    });
    if (pauses.status !== 'ok') {
      missed();
      return watermarks.pausedUnits;
    }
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
    // tolerates: unreadable pause state leaves pause watermarks unchanged, and a pass is owed.
    missed();
    return watermarks.pausedUnits;
  }
}
