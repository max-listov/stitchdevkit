import type { RunTime } from '../../../src/run-times.ts';
import type { DeliverySpan, DeliveryWaiting, KeptDelivery } from './delivery-contract.ts';

/**
 * The time in line of a delivery, by whom it waited for: the three parts add up to its stage `queue`. It
 * waited for others while at least one run that is not its own held what it needed, because without that run
 * it would have started; every such run is named with the time it was in the way.
 */
export function deliveryWaiting(
  delivery: Pick<KeptDelivery, 'id' | 'project' | 'labels'>,
  runs: readonly RunTime[],
  spans: readonly DeliverySpan[],
): DeliveryWaiting {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const isOwn = (
    holder: NonNullable<NonNullable<RunTime['waited']>[number]['holders']>[number],
  ): boolean =>
    (holder.id !== null && byId.has(holder.id)) ||
    (holder.deliveries.length > 0
      ? holder.deliveries.includes(delivery.id)
      : holder.project === delivery.project &&
        holder.label !== null &&
        delivery.labels.includes(holder.label));
  const parts = { ownMs: 0, othersMs: 0, unknownMs: 0 };
  const others = new Map<string, DeliveryWaiting['others'][number]>();
  for (const span of spans) {
    if (span.stage !== 'queue') continue;
    const [from, to] = [Date.parse(span.startedAt), Date.parse(span.finishedAt)];
    const waited = byId.get(span.runId ?? '')?.waited ?? null;
    if (waited === null) {
      parts.unknownMs += to - from;
      continue;
    }
    /* It got its place at once: what is left is the start of the run itself. */
    if (waited.length === 0) parts.ownMs += to - from;
    for (const [index, wait] of waited.entries()) {
      /* The first and the last one take what the clocks of the run and of its wait leave between them. */
      const start = index === 0 ? from : Math.max(from, Date.parse(wait.startedAt));
      const next = waited[index + 1];
      const end = next === undefined ? to : Math.min(to, Date.parse(next.startedAt));
      const durationMs = end - start;
      if (durationMs <= 0) continue;
      const foreign = wait.holders?.filter((holder) => !isOwn(holder));
      if (foreign === undefined) parts.unknownMs += durationMs;
      else if (foreign.length === 0) parts.ownMs += durationMs;
      else {
        parts.othersMs += durationMs;
        const named = new Map(
          foreign.map(({ project, label }) => [
            JSON.stringify([project, label, wait.resource]),
            { project, label, resource: wait.resource },
          ]),
        );
        for (const [key, who] of named)
          others.set(key, {
            ...who,
            durationMs: (others.get(key)?.durationMs ?? 0) + durationMs,
          });
      }
    }
  }
  return {
    ...parts,
    others: [...others.values()].sort(
      (left, right) => right.durationMs - left.durationMs,
    ),
  };
}
