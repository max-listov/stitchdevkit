import { randomUUID } from 'node:crypto';
import { type NodeJob, NodeJobFrameSchema } from '../../node/job/node-job-contract.ts';
import type { RuntimeOperation } from '../operation/operation-store.ts';
import { RuntimeOperationFrameSchema } from '../owner/owner-outcomes.ts';

/**
 * One implementation of «watch a durable record change», used by both records.
 *
 * Jobs needed exactly this and the acceptance for them said it in the strongest
 * possible terms: observation and cancellation through what already exists, with no
 * second path. A second queue, a second gap rule and a second subscriber bound
 * would be that second path — and the two would diverge on the first fix, because
 * the interesting behaviour here is not the record but the back-pressure: a
 * subscriber that falls behind is collapsed to one `gap` frame rather than served
 * stale history, and a reader that learns that rule twice learns it differently.
 *
 * What is generic is the mechanics; what each record supplies is its identity, its
 * sequence and how a frame of it is shaped. Nothing about a job leaked into the
 * operation hub and nothing about an operation into the job hub.
 */

type QueuedEvent<Record> = { record: Record; kind: 'snapshot' | 'change' | 'gap' };
type Subscriber<Record> = { queue: QueuedEvent<Record>[]; wake: (() => void) | null };

function createDurableRecordHub<Record, Frame>(input: {
  idOf: (record: Record) => string;
  sequenceOf: (record: Record) => number;
  frame: (value: {
    epoch: string;
    sequence: number;
    kind: 'snapshot' | 'change' | 'gap';
    record: Record;
  }) => Frame;
  /** The word a refusal uses, so a limit names the thing it is protecting. */
  subscriberLimitError: string;
  maxSubscribers?: number;
  maxQueued?: number;
}) {
  const epoch = randomUUID();
  const maxSubscribers = input.maxSubscribers ?? 32;
  const maxQueued = input.maxQueued ?? 16;
  const subscribers = new Map<string, Set<Subscriber<Record>>>();
  const count = () =>
    [...subscribers.values()].reduce((sum, entries) => sum + entries.size, 0);

  return {
    epoch,
    count,
    publish(record: Record) {
      for (const subscriber of subscribers.get(input.idOf(record)) ?? []) {
        if (subscriber.queue.length >= maxQueued) {
          /*
           * A reader that fell behind is told it fell behind, once, and handed the
           * current state. Serving the backlog instead would pretend the gap did
           * not happen, and the reader would draw a history it never saw.
           */
          subscriber.queue.splice(0, subscriber.queue.length);
          subscriber.queue.push({ record, kind: 'gap' });
        } else subscriber.queue.push({ record, kind: 'change' });
        subscriber.wake?.();
        subscriber.wake = null;
      }
    },
    observe(value: { record: Record; afterSequence?: number; signal: AbortSignal }) {
      if (count() >= maxSubscribers) throw new Error(input.subscriberLimitError);
      const subscriber: Subscriber<Record> = { queue: [], wake: null };
      const id = input.idOf(value.record);
      const entries = subscribers.get(id) ?? new Set<Subscriber<Record>>();
      entries.add(subscriber);
      subscribers.set(id, entries);
      const sequence = input.sequenceOf(value.record);
      if (value.afterSequence === undefined)
        subscriber.queue.push({ record: value.record, kind: 'snapshot' });
      else if (sequence > value.afterSequence)
        subscriber.queue.push({ record: value.record, kind: 'change' });
      else if (sequence < value.afterSequence)
        subscriber.queue.push({ record: value.record, kind: 'gap' });
      const signal = value.signal;
      return (async function* () {
        try {
          while (!signal.aborted) {
            if (subscriber.queue.length === 0) {
              await new Promise<void>((resolve) => {
                subscriber.wake = resolve;
                signal.addEventListener('abort', () => resolve(), { once: true });
              });
            }
            const queued = subscriber.queue.shift();
            if (!queued) continue;
            yield input.frame({
              epoch,
              sequence: input.sequenceOf(queued.record),
              kind: queued.kind,
              record: queued.record,
            });
          }
        } finally {
          entries.delete(subscriber);
          if (entries.size === 0) subscribers.delete(id);
        }
      })();
    },
  };
}

export function createRuntimeEventHub(input?: {
  maxSubscribers?: number;
  maxQueued?: number;
}) {
  const hub = createDurableRecordHub<
    RuntimeOperation,
    ReturnType<typeof RuntimeOperationFrameSchema.parse>
  >({
    idOf: (operation) => operation.operationId,
    sequenceOf: (operation) => operation.sequence,
    frame: ({ epoch, sequence, kind, record }) =>
      RuntimeOperationFrameSchema.parse({
        schema: 'runtime-operation-frame/v1',
        epoch,
        sequence,
        kind,
        operation: record,
      }),
    subscriberLimitError: 'runtime-operation-subscriber-limit',
    ...(input?.maxSubscribers === undefined
      ? {}
      : { maxSubscribers: input.maxSubscribers }),
    ...(input?.maxQueued === undefined ? {} : { maxQueued: input.maxQueued }),
  });
  return {
    epoch: hub.epoch,
    count: hub.count,
    publish: (operation: RuntimeOperation) => hub.publish(operation),
    observe: (value: {
      operation: RuntimeOperation;
      afterSequence?: number;
      signal: AbortSignal;
    }) =>
      hub.observe({
        record: value.operation,
        ...(value.afterSequence === undefined
          ? {}
          : { afterSequence: value.afterSequence }),
        signal: value.signal,
      }),
  };
}
export type RuntimeEventHub = ReturnType<typeof createRuntimeEventHub>;

export function createNodeJobEventHub(input?: {
  maxSubscribers?: number;
  maxQueued?: number;
}) {
  const hub = createDurableRecordHub<
    NodeJob,
    ReturnType<typeof NodeJobFrameSchema.parse>
  >({
    idOf: (job) => job.jobId,
    sequenceOf: (job) => job.sequence,
    frame: ({ epoch, sequence, kind, record }) =>
      NodeJobFrameSchema.parse({
        schema: 'node-job-frame/v1',
        epoch,
        sequence,
        kind,
        job: record,
      }),
    subscriberLimitError: 'node-job-subscriber-limit',
    ...(input?.maxSubscribers === undefined
      ? {}
      : { maxSubscribers: input.maxSubscribers }),
    ...(input?.maxQueued === undefined ? {} : { maxQueued: input.maxQueued }),
  });
  return {
    epoch: hub.epoch,
    count: hub.count,
    publish: (job: NodeJob) => hub.publish(job),
    observe: (value: { job: NodeJob; afterSequence?: number; signal: AbortSignal }) =>
      hub.observe({
        record: value.job,
        ...(value.afterSequence === undefined
          ? {}
          : { afterSequence: value.afterSequence }),
        signal: value.signal,
      }),
  };
}
export type NodeJobEventHub = ReturnType<typeof createNodeJobEventHub>;
