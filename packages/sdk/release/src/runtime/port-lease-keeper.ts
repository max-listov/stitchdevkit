/**
 * Keeps a port lease alive for as long as the process that serves the port lives.
 *
 * The lease is what keeps the registry from handing the port to someone else. A renewal that
 * did not happen is never silent: a lease the registry no longer holds (`not-found`,
 * `operation-mismatch`) is lost for good, so it is named once and renewal stops; a renewal
 * that threw is named with its cause every time it fails, and says so when it has failed for
 * a whole lease lifetime. The returned function stops the keeper. The timer never holds the
 * process open on its own.
 */
export function keepPortLeased(input: {
  lease: { leaseId: string; port: number };
  ttlMs: number;
  alive: () => Promise<boolean>;
  renew: () => Promise<'renewed' | 'not-found' | 'operation-mismatch'>;
  intervalMs?: number;
  log?: (line: string, cause?: unknown) => void;
}): () => void {
  const intervalMs = input.intervalMs ?? Math.max(1_000, Math.floor(input.ttlMs / 3));
  const log = input.log ?? ((line, cause) => console.error(line, cause));
  const subject = `lease ${input.lease.leaseId} for port ${input.lease.port}`;
  let failedRenewals = 0;
  const interval = setInterval(() => {
    void (async () => {
      if (!(await input.alive())) {
        clearInterval(interval);
        return;
      }
      const renewed = await input.renew();
      if (renewed !== 'renewed') {
        clearInterval(interval);
        log(
          `runtime-port-lease-lost: ${subject} is ${renewed}; the process still serves the port`,
        );
        return;
      }
      failedRenewals = 0;
    })().catch((cause: unknown) => {
      failedRenewals += 1;
      const expired = failedRenewals * intervalMs >= input.ttlMs;
      log(
        `runtime-port-lease-renewal-failed: ${subject} (${failedRenewals} in a row${expired ? '; the lease has expired unrenewed' : ''})`,
        cause,
      );
    });
  }, intervalMs);
  interval.unref();
  return () => clearInterval(interval);
}
