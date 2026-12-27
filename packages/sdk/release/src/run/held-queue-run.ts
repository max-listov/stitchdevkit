import { type HeldQueueRun, parseHeldQueueRun } from '../node/held-run.ts';
import {
  admissionProcessIsHeld,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import { readRunAdmissions } from './admission-registry.ts';
import { probeRunHolderLease } from './queue-lease.ts';

/**
 * Verify that this process is executing inside a live queue-only (non-cgroup) run place.
 *
 * Follows the same "variable names, kernel/registry proves" rule as `heldNodeRun`: a stale
 * `DEVKIT_NODE_RUN_QUEUE` inherited after the owning run exited or was killed returns `null`
 * so the caller takes a fresh slot instead of bypassing the queue.
 */
export async function verifyHeldQueueRun(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  probe: ProcessInstanceProbe = {},
): Promise<HeldQueueRun | null> {
  const claimed = parseHeldQueueRun(environment);
  if (claimed === null) return null;
  // tolerates: missing or unreadable admission state cannot prove a live slot; caller re-admits.
  const registry = await readRunAdmissions(claimed.stateRoot).catch(() => null);
  if (registry === null) return null;
  const entry = registry.admissions.find(
    (candidate) =>
      candidate.admissionId === claimed.admissionId && candidate.pid === claimed.ownerPid,
  );
  if (entry === undefined) return null;
  const leaseState = await probeRunHolderLease(claimed.stateRoot, claimed.admissionId);
  if (leaseState === 'released') return null;
  if (!(await admissionProcessIsHeld(entry, probe))) return null;
  return claimed;
}
