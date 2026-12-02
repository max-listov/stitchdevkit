import { heldNodeRun, parseHeldQueueRun } from '../node/held-run.ts';
import { readNodeRunPolicy } from '../node/run-policy.ts';
import {
  measureOutsideQueue,
  type OutsideQueueEntry,
  readOutsideQueuePolicy,
} from './outside-queue.ts';

export interface OutsideQueueWatch {
  /** Stop measuring; the busiest each cgroup was in any window while the watch ran. */
  stop(): Promise<OutsideQueueEntry[]>;
}

/**
 * Measure heavy work outside the queue for as long as a run lasts.
 *
 * A run that fails on a timeout is read first by the person who started it, and what else ran on the
 * node at that moment is gone by the time they ask: the measurement has to be taken while it happens.
 * One window after another, keeping each cgroup's busiest window. Nothing is watched where the node
 * declares no policy for it, nor inside a run that already holds a place: its outer run watches.
 */
export async function watchOutsideQueue(
  input: {
    measure?: typeof measureOutsideQueue;
    environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<OutsideQueueWatch | null> {
  /* Inside a run place, as `devkit-run` itself decides it: the variable names the run, the cgroup proves it. */
  const environment = input.environment ?? Bun.env;
  if (heldNodeRun(environment) !== null || parseHeldQueueRun(environment) !== null)
    return null;
  // tolerates: an unreadable run policy is refused by the admission that reads it next, by name.
  const node = await readNodeRunPolicy().catch(() => null);
  const slice = node?.policy.placement?.slice;
  if (!node || !slice) return null;
  const policy = await readOutsideQueuePolicy(node.policyDirectory);
  if (policy === null) return null;
  const busiest = new Map<string, OutsideQueueEntry>();
  const stopped = new AbortController();
  const wait = (milliseconds: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, milliseconds);
      stopped.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      const found = await (input.measure ?? measureOutsideQueue)({ policy, slice, wait });
      /* A window cut short by the end of the run measured less than its length: it is not kept. */
      if (stopped.signal.aborted) break;
      for (const entry of found) {
        const known = busiest.get(entry.cgroup);
        if (!known || entry.cpuPercent > known.cpuPercent)
          busiest.set(entry.cgroup, entry);
      }
    }
  })();
  return {
    async stop() {
      stopped.abort();
      await loop;
      return [...busiest.values()].sort(
        (left, right) => right.cpuPercent - left.cpuPercent,
      );
    },
  };
}
