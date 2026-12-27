import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import { RunWorkloadError } from './errors.ts';

/** Direct spawning process is the supervisor; unavailable lifetime evidence refuses work. */
export async function ownWorkloadLaunchLifetime(timeoutMs: number) {
  const pid = process.ppid;
  if (pid <= 1) throw new RunWorkloadError('run-workload-supervisor-unavailable');
  const observed = await observeProcessInstance(pid);
  if (observed.state !== 'observed')
    throw new RunWorkloadError('run-workload-supervisor-unavailable', undefined, {
      cause: observed.cause,
    });
  const initial = await probeProcessOwner(pid, observed.instance);
  if (initial.identity !== 'matched' || initial.liveness !== 'alive')
    throw new RunWorkloadError('run-workload-supervisor-unavailable');
  const controller = new AbortController();
  const terminate = () =>
    controller.abort(new RunWorkloadError('run-workload-cancelled', 'SIGTERM'));
  const interrupt = () =>
    controller.abort(new RunWorkloadError('run-workload-cancelled', 'SIGINT'));
  process.on('SIGTERM', terminate);
  process.on('SIGINT', interrupt);
  let endsAt = performance.now() + timeoutMs;
  const armed = () =>
    setTimeout(
      () => controller.abort(new RunWorkloadError('run-workload-deadline-exceeded')),
      Math.max(0, endsAt - performance.now()),
    );
  let timer = armed();
  let closed = false;
  const monitor = (async () => {
    while (!closed && !controller.signal.aborted) {
      const current = await probeProcessOwner(pid, observed.instance);
      if (current.identity !== 'matched' || current.liveness !== 'alive') {
        controller.abort(
          new RunWorkloadError(
            current.liveness === 'gone'
              ? 'run-workload-supervisor-ended'
              : 'run-workload-supervisor-unavailable',
            undefined,
            { cause: current.cause },
          ),
        );
        return;
      }
      if (!closed) await Bun.sleep(25);
    }
  })().catch((cause: unknown) => controller.abort(cause));
  return {
    signal: controller.signal,
    /** The wait for the place grew: the launch keeps the time its payload was given. */
    extend(ms: number) {
      if (closed) return;
      clearTimeout(timer);
      endsAt += ms;
      timer = armed();
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      process.removeListener('SIGTERM', terminate);
      process.removeListener('SIGINT', interrupt);
      await monitor;
    },
  };
}

/** Read a finite binary input with a cap and the same abort/deadline as the payload. */
export async function readWorkloadLaunchStdin(maxBytes: number, signal: AbortSignal) {
  const reader = Bun.stdin.stream().getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // tolerates: a reader that is already closed or failed; cancelling it has nothing left to do.
  const abort = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return Buffer.concat(chunks, size);
      size += chunk.value.byteLength;
      if (size > maxBytes)
        throw new RunWorkloadError('run-workload-stdin-budget-exceeded');
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}
