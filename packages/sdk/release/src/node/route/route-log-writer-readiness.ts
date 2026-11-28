import { setTimeout as delay } from 'node:timers/promises';
import type { RouteLogWriterReceipt } from '../../contract/route-logging.ts';
import { inspectRouteLogWriters } from './route-log-writer.ts';

/** Signal acknowledgement precedes nginx opening the new generation's log files. */
export async function waitForRouteLogWriters(
  input: Parameters<typeof inspectRouteLogWriters>[0],
  inspect = inspectRouteLogWriters,
): Promise<RouteLogWriterReceipt> {
  const timeoutMs = input.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000)
    throw new Error('invalid writer readiness deadline');
  const deadline = performance.now() + timeoutMs;
  const pendingReasons = new Set(
    input.sources.map((source) => `writer-not-open:${source.sourceId}`),
  );
  let lastReceipt: RouteLogWriterReceipt | undefined;
  const expired = () =>
    new Error(
      `writer-readiness-deadline-exceeded${lastReceipt ? `: ${lastReceipt.reasons.join('; ')}` : ''}`,
    );
  const controller = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  const interruption = Promise.withResolvers<never>();
  const onAbort = () => interruption.reject(signal.reason);
  const timer = setTimeout(() => controller.abort(expired()), timeoutMs);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw expired();
      const receipt = await Promise.race([
        inspect({ ...input, signal, timeoutMs: Math.max(1, Math.ceil(remaining)) }),
        interruption.promise,
      ]);
      lastReceipt = receipt;
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw expired();
      if (
        receipt.status === 'verified' ||
        receipt.reasons.length === 0 ||
        receipt.reasons.some((reason) => !pendingReasons.has(reason))
      )
        return receipt;
      const waitMs = Math.min(100, deadline - performance.now());
      if (waitMs <= 0) throw expired();
      await delay(waitMs, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
