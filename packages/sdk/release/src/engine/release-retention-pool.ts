type SettledInspection<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown };

/**
 * Inspect directory entries through a continuous bounded worker pool while consuming outcomes
 * strictly in canonical index order. Rejections stop dispatching later indices, report the
 * first failure in canonical order, and drain in-flight workers before returning.
 */
export async function inspectEntriesWithPool<Item, Result>(
  items: readonly Item[],
  concurrency: number,
  inspect: (item: Item) => Promise<Result>,
  beforeCommit: () => Promise<void>,
  onEntry: (
    value: Result,
    controls: { pause: () => void; resume: () => void },
  ) => Promise<void>,
): Promise<void> {
  const total = items.length;
  if (total === 0) return;
  const workerCount = Math.min(concurrency, total);
  const windowSize = concurrency * 2;
  const outcomes = new Map<number, SettledInspection<Result>>();
  let nextDispatch = 0;
  let nextCommit = 0;
  let failedAt = total;
  let stop = false;
  let paused = false;
  let waitConsumer: (() => void) | null = null;
  const waitWorkers: Array<() => void> = [];

  const wakeConsumer = (): void => {
    const resolve = waitConsumer;
    if (resolve) {
      waitConsumer = null;
      resolve();
    }
  };
  const wakeWorkers = (): void => {
    while (waitWorkers.length > 0) waitWorkers.pop()?.();
  };
  const controls = {
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      wakeWorkers();
    },
  };

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (stop || nextDispatch >= failedAt) return;
      if (paused || nextDispatch - nextCommit >= windowSize) {
        await new Promise<void>((resolve) => {
          waitWorkers.push(resolve);
        });
        continue;
      }
      const index = nextDispatch;
      nextDispatch += 1;
      const item = items[index];
      if (item === undefined) return;
      let outcome: SettledInspection<Result>;
      try {
        outcome = { status: 'fulfilled', value: await inspect(item) };
      } catch (reason) {
        outcome = { status: 'rejected', reason };
        if (index < failedAt) failedAt = index;
      }
      outcomes.set(index, outcome);
      if (index === nextCommit) wakeConsumer();
    }
  };

  const workers = Array.from({ length: workerCount }, () => runWorker());
  try {
    while (nextCommit < total) {
      const outcome = outcomes.get(nextCommit);
      if (!outcome) {
        await new Promise<void>((resolve) => {
          waitConsumer = resolve;
        });
        continue;
      }
      outcomes.delete(nextCommit);
      nextCommit += 1;
      wakeWorkers();
      await beforeCommit();
      if (outcome.status === 'rejected') throw outcome.reason;
      await onEntry(outcome.value, controls);
    }
  } finally {
    stop = true;
    wakeWorkers();
    await Promise.all(workers);
  }
}
