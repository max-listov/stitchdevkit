import type { ReleaseActor } from '../../../src/release-actor.ts';
import type { AppsControlSurface } from '../apps-control/contract.ts';
import type { HostAppsRestartResult } from './contract-events.ts';

export interface HostAppsControlOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Where the request was made, for the node's application control journal. */
  surface?: AppsControlSurface;
  /** Who asked, when the caller knows it; resolved from the process otherwise. */
  actor?: ReleaseActor;
}
export interface HostAppsControlInvocation {
  signal: AbortSignal;
  timeoutMs: number;
  accepted: boolean;
  invocationId?: string;
  cancelled(): Extract<HostAppsRestartResult, { status: 'cancelled' }>;
  close(): void;
}
/** Cancellation ends this invocation; it never claims to undo an accepted manager action. */
export function createHostAppsControlInvocation(
  options: HostAppsControlOptions = {},
): HostAppsControlInvocation {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000)
    throw new Error('Host apps control timeout must be finite and at most one hour');
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('Host apps control deadline exceeded')),
    timeoutMs,
  );
  timer.unref();
  const invocation: HostAppsControlInvocation = {
    signal: controller.signal,
    timeoutMs,
    accepted: false,
    cancelled(): Extract<HostAppsRestartResult, { status: 'cancelled' }> {
      return {
        status: 'cancelled',
        effect: invocation.accepted ? 'unknown' : 'not-started',
        ...(invocation.invocationId ? { invocationId: invocation.invocationId } : {}),
      };
    },
    close() {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    },
  };
  return invocation;
}
