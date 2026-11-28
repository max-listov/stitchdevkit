import { buildExecution } from './build-resource-context.ts';

/**
 * How many of a stage's commands may run at once, from the node that is the only
 * party able to know it; `undefined` is a node that declared nothing.
 */
export function declaredStageConcurrency(): number | undefined {
  return buildExecution.getStore()?.policy?.stageConcurrency;
}

/**
 * Run every item and keep the results in item order, with at most `limit` running at
 * once; no limit, or a limit that covers every item, starts them all together.
 */
export async function inWaves<T, R>(
  items: readonly T[],
  limit: number | undefined,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  if (limit === undefined || limit >= items.length) {
    return Promise.all(items.map((item) => run(item)));
  }
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await run(item);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
