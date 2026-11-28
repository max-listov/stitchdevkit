import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { canonicalDigest } from '../canonical-json.ts';
import { HEARTBEAT_INTERVAL_MAX_MS, HEARTBEAT_INTERVAL_MS } from './budgets.ts';
import type { ConsumerUpdateLease } from './owner-contract.ts';
import { consumerUpdateLockPath, ownerFileIdentity } from './owner-state.ts';

/**
 * A held descriptor checks, at every beat and in `assert`, that the lock path still names the
 * leased inode: a lock replaced under a running update is a second writer.
 */
export async function beginConsumerUpdateLockHeartbeat(
  lease: ConsumerUpdateLease,
  intervalMs = HEARTBEAT_INTERVAL_MS,
) {
  if (
    !Number.isFinite(intervalMs) ||
    intervalMs < 1 ||
    intervalMs > HEARTBEAT_INTERVAL_MAX_MS
  )
    throw new Error('Consumer update held lock heartbeat interval refused');
  const lockPath = consumerUpdateLockPath(lease.launch.consumerRoot);
  const handle = await open(
    lockPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let failure: unknown;
  let pending: Promise<void> | undefined;
  const verify = async () => {
    const descriptor = await handle.stat({ bigint: true });
    if (
      String(descriptor.dev) !== lease.lockIdentity.device ||
      String(descriptor.ino) !== lease.lockIdentity.inode ||
      canonicalDigest(await ownerFileIdentity(lockPath)) !==
        canonicalDigest(lease.lockIdentity)
    )
      throw new Error('Consumer update heartbeat held lock inode drift refused');
  };
  try {
    await verify();
  } catch (error) {
    await handle.close();
    throw error;
  }
  const timer = setInterval(() => {
    if (pending || failure !== undefined) return;
    pending = verify()
      .catch((error: unknown) => {
        failure = error;
      })
      .finally(() => {
        pending = undefined;
      });
  }, intervalMs);
  return {
    assert() {
      if (failure !== undefined) throw failure;
    },
    async close() {
      clearInterval(timer);
      await pending;
      await handle.close();
      if (failure !== undefined) throw failure;
    },
  };
}
