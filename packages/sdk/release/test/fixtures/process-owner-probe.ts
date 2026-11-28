import type { ProcessOwnerProbe } from '../../src/process/process-owner-probe.ts';

/**
 * A whole `probeProcessOwner` for a machine the test describes: the pids in
 * `alive` are running and every other pid is gone. The production decision
 * (`holderIsGone`) still runs on top of this evidence.
 */
export function probeWhere(alive: (pid: number) => boolean): ProcessOwnerProbe {
  return async (pid) =>
    alive(pid)
      ? { liveness: 'alive', identity: 'matched' }
      : { liveness: 'gone', identity: 'pid-gone' };
}
