import { expect, test } from 'bun:test';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../test/fixtures/until.ts';
import { HEARTBEAT_INTERVAL_MAX_MS } from '../src/consumer-update/budgets.ts';
import type { ConsumerUpdateLease } from '../src/consumer-update/owner-contract.ts';
import { beginConsumerUpdateLockHeartbeat } from '../src/consumer-update/owner-heartbeat.ts';
import { consumerProcessInstance } from '../src/consumer-update/owner-native.ts';
import {
  CONSUMER_UPDATE_LOCK_OPTIONS,
  consumerUpdateLockPath,
  ownerFileIdentity,
} from '../src/consumer-update/owner-state.ts';
import { launchIntent, leaseFor } from './fixtures/consumer-owner-records.ts';

const temp = temporaryRoots();
async function heldLock(
  run: (input: { lockPath: string; lease: ConsumerUpdateLease }) => Promise<void>,
) {
  const root = await temp('consumer-lock-heartbeat-');
  await mkdir(path.join(root, '.devkit'));
  const lockPath = consumerUpdateLockPath(root);
  await withExclusiveLock(
    lockPath,
    async () => {
      const worker = await consumerProcessInstance(process.pid);
      const now = Date.now();
      const lease = leaseFor(
        launchIntent({ consumerRoot: root, createdAt: now }, worker),
        worker,
        now,
      );
      lease.lockIdentity = await ownerFileIdentity(lockPath);
      await run({ lockPath, lease });
    },
    CONSUMER_UPDATE_LOCK_OPTIONS,
  );
}

test('heartbeat preserves the actual held inode while a competing writer is refused', async () => {
  await heldLock(async ({ lockPath, lease }) => {
    const heartbeat = await beginConsumerUpdateLockHeartbeat(lease, 1);
    try {
      let entered = false;
      await expect(
        withExclusiveLock(
          lockPath,
          () => {
            entered = true;
          },
          { timeoutMs: 20, ownerlessGraceMs: null },
        ),
      ).rejects.toThrow('held');
      expect(entered).toBe(false);
      expect(() => heartbeat.assert()).not.toThrow();
      expect(await ownerFileIdentity(lockPath)).toEqual(lease.lockIdentity);
    } finally {
      await heartbeat.close();
    }
  });
});

const REPLACEMENT_REFUSAL =
  /held lock inode drift|owner file identity is not regular|ENOENT/;

test('replacement under a held descriptor is detected and retained as a refusal at close', async () => {
  await heldLock(async ({ lockPath, lease }) => {
    const heartbeat = await beginConsumerUpdateLockHeartbeat(lease, 1);
    const retained = `${lockPath}.retained`;
    const failures: unknown[] = [];
    let renamed = false;
    let closed = false;
    try {
      await rename(lockPath, retained);
      renamed = true;
      await writeFile(lockPath, 'second writer');
      const refusal = await untilRead(
        () => {
          try {
            heartbeat.assert();
            return null;
          } catch (cause) {
            return cause;
          }
        },
        (cause) => cause instanceof Error,
        5000,
        'heartbeat observes actual replacement inode',
      );
      /* While the second writer is still being published the heartbeat may meet no lock at all: any of these is the refusal. */
      expect(String(refusal)).toMatch(REPLACEMENT_REFUSAL);
      const closing = heartbeat.close();
      closed = true;
      await expect(closing).rejects.toThrow(REPLACEMENT_REFUSAL);
    } catch (cause) {
      failures.push(cause);
    } finally {
      if (!closed) {
        const [result] = await Promise.allSettled([heartbeat.close()]);
        if (result?.status === 'rejected') failures.push(result.reason);
      }
      if (renamed) {
        try {
          await rm(lockPath, { force: true });
          await rename(retained, lockPath);
        } catch (cause) {
          failures.push(cause);
        }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Heartbeat control and cleanup failed');
  });
});

test('initial identity mismatch refuses before a heartbeat can authorize anything', async () => {
  await heldLock(async ({ lease }) => {
    await expect(
      beginConsumerUpdateLockHeartbeat(
        {
          ...lease,
          lockIdentity: { ...lease.lockIdentity, inode: `${lease.lockIdentity.inode}0` },
        },
        1,
      ),
    ).rejects.toThrow('held lock inode drift');
    const valid = await beginConsumerUpdateLockHeartbeat(lease, 1);
    await valid.close();
  });
});

test('an update lock symlink is refused by the actual descriptor open', async () => {
  await heldLock(async ({ lockPath, lease }) => {
    const retained = `${lockPath}.retained`;
    await rename(lockPath, retained);
    try {
      await symlink(retained, lockPath);
      await expect(beginConsumerUpdateLockHeartbeat(lease, 1)).rejects.toThrow();
    } finally {
      await rm(lockPath);
      await rename(retained, lockPath);
    }
  });
});

test('invalid intervals are refused with the lock still exclusively held', async () => {
  await heldLock(async ({ lease }) => {
    for (const interval of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      HEARTBEAT_INTERVAL_MAX_MS + 1,
    ])
      await expect(beginConsumerUpdateLockHeartbeat(lease, interval)).rejects.toThrow(
        'interval refused',
      );
  });
});
