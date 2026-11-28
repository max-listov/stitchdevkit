import { RunWorkloadError } from './errors.ts';

/**
 * The scratch budget as a refusal, or `null` while the measured bytes fit it.
 *
 * The guard asks this once before it admits the payload and again on every monitor pass, so
 * the start and the monitor can never disagree about what "over budget" means.
 */
export function scratchExceeded(usedBytes: number, scratchMb: number): Error | null {
  return usedBytes > scratchMb * 1024 * 1024
    ? new RunWorkloadError('run-workload-scratch-exceeded')
    : null;
}

/**
 * The free-space reserve as a refusal, or `null` while the filesystem keeps it.
 *
 * A manifest without a reserve declares none, so nothing is refused. The message carries the
 * measured free bytes and the reserve: it is the only evidence the operator gets of why the
 * payload was stopped.
 */
export function diskReserveExceeded(
  freeBytes: number,
  reserveBytes: number | undefined,
): Error | null {
  return reserveBytes !== undefined && freeBytes < reserveBytes
    ? new Error(
        `run-workload-disk-reserve-exceeded: free=${freeBytes} B; reserve=${reserveBytes} B`,
      )
    : null;
}
