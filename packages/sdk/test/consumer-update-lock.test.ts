import { expect, test } from 'bun:test';
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  CONSUMER_UPDATE_LOCK_OPTIONS,
  consumerUpdateLockPath,
} from '../src/consumer-update/owner-state.ts';

const tempRoot = temporaryRoots();

/**
 * What DevKit decides about the consumer lock: age grants nothing, and the lock is private.
 * The primitive's own guarantees (FIFO order, symlink and hardlink refusal, PID reuse,
 * cancellation) are StitchKit's and are not tested here; the owner-protocol tests
 * hold this lock in a real worker.
 */
test('the consumer lock retains ownerless state of any age, refuses a contender while its owner lives, and is private', async () => {
  const root = await tempRoot('consumer-lock-contract-');
  const lock = consumerUpdateLockPath(root);
  await mkdir(path.dirname(lock));
  const contend = (timeoutMs: number) =>
    withExclusiveLock(
      lock,
      async () => {
        throw new Error('overlap');
      },
      { ...CONSUMER_UPDATE_LOCK_OPTIONS, timeoutMs },
    );

  await writeFile(lock, '');
  await utimes(lock, new Date(0), new Date(0));
  await expect(contend(10)).rejects.toThrow('held');
  expect(await stat(lock)).toBeDefined();
  await rm(lock);

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired = () => {};
  const ready = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const holder = withExclusiveLock(
    lock,
    async () => {
      expect((await stat(lock)).mode & 0o777).toBe(0o600);
      acquired();
      await held;
    },
    CONSUMER_UPDATE_LOCK_OPTIONS,
  );
  await ready;
  await utimes(lock, new Date(0), new Date(0));
  await expect(contend(10)).rejects.toThrow('held');
  release();
  await holder;
  expect(
    await withExclusiveLock(lock, async () => 42, CONSUMER_UPDATE_LOCK_OPTIONS),
  ).toBe(42);
});
