/** Bound active reads and join every worker before its caller releases the result store. */
export async function forEachSiteAddress(
  items: readonly string[],
  concurrency: number,
  visit: (address: string) => Promise<void>,
): Promise<void> {
  const remaining = items.values();
  let stopped = false;
  const worker = async () => {
    try {
      for (const address of remaining) {
        if (stopped) return;
        await visit(address);
      }
    } catch (cause) {
      stopped = true;
      throw cause;
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, items.length) }, worker),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
