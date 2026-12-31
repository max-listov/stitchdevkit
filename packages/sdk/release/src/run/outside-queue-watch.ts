import { heldNodeRun, parseHeldQueueRun } from '../node/held-run.ts';
import type { OutsideQueueEntry } from './outside-queue.ts';
import {
  type NodeOutsideQueue,
  outsideQueueKey,
  resolveNodeOutsideQueue,
} from './outside-queue-node.ts';

/**
 * A window reads every process of the machine, and every run of the machine watches. One window straight after another
 * took 5 % of a core for a run that slept. Work heavy enough to slow a run down is still there five windows later.
 */
const RESTED_WINDOWS = 5;

export interface OutsideQueueObservation {
  /** The busiest each cgroup or build was in any window while the watch ran. */
  found: OutsideQueueEntry[];
  /** Why no window at all could be measured; `null` when at least one was, or none had ended yet. */
  unmeasured: string | null;
}

export interface OutsideQueueWatch {
  /** Stop measuring and answer what was seen. */
  stop(): Promise<OutsideQueueObservation>;
}

/**
 * Measure heavy work outside the queue for as long as a run lasts.
 *
 * A run that fails on a timeout is read first by the person who started it, and what else ran on the
 * node at that moment is gone by the time they ask: the measurement has to be taken while it happens.
 * A window at the start and then one in six, keeping the busiest window of each cgroup or build. Nothing is watched
 * where the node declares no policy for it, nor inside a run that already holds a place: its outer run
 * watches. A window that cannot be read is passed over: the run it watches is not failed by it.
 */
export async function watchOutsideQueue(
  input: {
    resolve?: () => Promise<NodeOutsideQueue>;
    environment?: Readonly<Record<string, string | undefined>>;
    /** What a test replaces: the rest between two windows. */
    rest?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<OutsideQueueWatch | null> {
  /* Inside a run place, as `devkit run` itself decides it: the variable names the run, the cgroup proves it. */
  const environment = input.environment ?? Bun.env;
  if (heldNodeRun(environment) !== null || parseHeldQueueRun(environment) !== null)
    return null;
  // tolerates: an unreadable run policy is refused by the admission that reads it next, by name.
  const node = await (input.resolve ?? resolveNodeOutsideQueue)().catch(() => null);
  if (node?.status !== 'declared') return null;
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
  const rest = () =>
    (input.rest ?? wait)(node.policy.windowSeconds * 1000 * RESTED_WINDOWS);
  let measured = false;
  let failure: string | null = null;
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      let found: OutsideQueueEntry[];
      try {
        found = await node.measure({ wait, signal: stopped.signal });
        measured = true;
      } catch (error) {
        // tolerates: a window nobody could read says nothing about the run; `unmeasured` carries why.
        failure = error instanceof Error ? error.message : String(error);
        await rest();
        continue;
      }
      /* A window cut short by the end of the run measured less than its length: it is not kept. */
      if (stopped.signal.aborted) break;
      for (const entry of found) {
        const key = outsideQueueKey(entry);
        const known = busiest.get(key);
        if (!known || entry.cpuPercent > known.cpuPercent) busiest.set(key, entry);
      }
      await rest();
    }
  })();
  return {
    async stop() {
      stopped.abort();
      await loop;
      return {
        found: [...busiest.values()].sort(
          (left, right) => right.cpuPercent - left.cpuPercent,
        ),
        unmeasured: measured ? null : failure,
      };
    },
  };
}
