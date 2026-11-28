import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { probeProcessOwner } from 'stitchkit/process';
import { LAUNCH_VALIDITY_MS, REAP_SCAN_MAX } from './budgets.ts';
import type { ConsumerUpdateLease } from './owner-contract.ts';
import { leavesPartialTree, recordConsumerUpdateCrash } from './owner-crash-record.ts';
import {
  admissionRecord,
  type ConsumerUpdateOwnerContext,
  consumerUpdateOwnerDirectory,
  isMissingOwnerRecord,
  launchRecord,
  leaseRecord,
  readConsumerUpdateLaunchIntent,
  readConsumerUpdateLease,
  removeOwnerRecord,
  targetRecord,
} from './owner-state.ts';

/** Every per-launch entry the owner state directory can hold; the name carries the launch id. */
const LAUNCH_ENTRY =
  /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.(?:launch\.json|target\.json|admission\.json|cancel\.json|lease\.json|runtime)$/;

type ConsumerUpdateReap = {
  launchId: string;
  /** What proved the launch can never settle: its worker is gone, or its intent expired unclaimed. */
  reason: 'worker-gone' | 'launch-expired';
  /** The phase the dead worker last published; `applying` and `settling` mean the consumer tree may be partial. */
  phase: ConsumerUpdateLease['phase'] | null;
  /** The consumer's retained record of a worker that died with a possibly partial tree. */
  crashRecord: string | null;
};

type ConsumerUpdateReapOutcome = {
  reaped: ConsumerUpdateReap[];
  /** Launches whose state could not be read or whose worker could not be probed; they are kept. */
  unverifiable: Array<{ launchId: string; cause: unknown }>;
};

type DeadLaunch = {
  reason: ConsumerUpdateReap['reason'];
  /** The lease of the dead worker, when it published one. */
  lease: ConsumerUpdateLease | null;
};

/**
 * Why a launch can no longer settle, or `null` while it still can.
 *
 * A launch settles through its worker, so a lease whose exact worker instance is gone is
 * dead whatever phase it published, once it has gone unchanged for one launch validity. A launch with no lease is waiting for a worker that
 * has not started; it is dead only once its finite intent has expired. A worker that
 * cannot be probed is never declared gone.
 */
async function deadLaunchReason(
  launchId: string,
  context: ConsumerUpdateOwnerContext,
  now: number,
): Promise<DeadLaunch | null> {
  const lease = await readConsumerUpdateLease(launchId, context);
  if (lease) {
    // The controller that owns a launch reads its terminal lease after the worker exits; that read
    // is never raced by another controller's pass.
    if (now - Date.parse(lease.updatedAt) < LAUNCH_VALIDITY_MS) return null;
    const owner = await probeProcessOwner(lease.worker.pid, lease.worker.instance);
    return owner.liveness === 'gone' ? { reason: 'worker-gone', lease } : null;
  }
  try {
    const intent = await readConsumerUpdateLaunchIntent(launchId, context);
    return Date.parse(intent.expiresAt) <= now
      ? { reason: 'launch-expired', lease: null }
      : null;
  } catch (error) {
    if (!isMissingOwnerRecord(error)) throw error;
  }
  // No intent: only a runtime directory or stray records remain, from a controller that died
  // before publishing one. They are debris once older than any launch could still be waiting.
  const directory = consumerUpdateOwnerDirectory(context);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(`${launchId}.`)) continue;
    const { mtimeMs } = await lstat(path.join(directory, name));
    if (now - mtimeMs < LAUNCH_VALIDITY_MS) return null;
  }
  return { reason: 'launch-expired', lease: null };
}

async function removeLaunchState(
  launchId: string,
  context: ConsumerUpdateOwnerContext,
): Promise<void> {
  await rm(path.join(consumerUpdateOwnerDirectory(context), `${launchId}.runtime`), {
    recursive: true,
    force: true,
  });
  for (const record of [
    launchRecord(launchId),
    targetRecord(launchId),
    admissionRecord(launchId),
    `${launchId}.cancel.json`,
    leaseRecord(launchId),
  ])
    await removeOwnerRecord(record, context);
}

/**
 * Release the state of launches that provably can never settle.
 *
 * A worker killed before it settles leaves its lease, records and runtime copy behind, and
 * nothing else removes them: the lease inventory grows until enumerating it refuses and every
 * later admission with it. Reaping runs before a new launch is created, so a crashed
 * update never costs the next one. A pass examines at most `REAP_SCAN_MAX` state entries, in
 * name order; a larger backlog drains over successive launches. Each released launch is
 * reported, including the phase its worker died in. A worker that died in `applying` or
 * `settling` leaves its lease as a crash record in the consumer before the launch state is
 * released, and a launch whose record cannot be written is kept, so the evidence is never
 * the thing a reap destroys.
 */
export async function reapDeadConsumerUpdateLaunches(
  context: ConsumerUpdateOwnerContext = {},
  now = Date.now(),
): Promise<ConsumerUpdateReapOutcome> {
  const names = await readdir(consumerUpdateOwnerDirectory(context)).catch(
    (error: unknown) => {
      if (isMissingOwnerRecord(error)) return [];
      throw error;
    },
  );
  const launchIds = new Set<string>();
  for (const name of names.sort().slice(0, REAP_SCAN_MAX)) {
    const launchId = LAUNCH_ENTRY.exec(name)?.[1];
    if (launchId) launchIds.add(launchId);
  }
  const outcome: ConsumerUpdateReapOutcome = { reaped: [], unverifiable: [] };
  for (const launchId of launchIds) {
    try {
      const dead = await deadLaunchReason(launchId, context, now);
      if (!dead) continue;
      const { lease, reason } = dead;
      const crashRecord =
        lease && leavesPartialTree(lease.phase)
          ? await recordConsumerUpdateCrash(lease, now)
          : null;
      await removeLaunchState(launchId, context);
      outcome.reaped.push({ launchId, reason, phase: lease?.phase ?? null, crashRecord });
    } catch (cause) {
      outcome.unverifiable.push({ launchId, cause });
    }
  }
  return outcome;
}
