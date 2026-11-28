import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { nodeStateLockFile, withNodeStateLock } from '../src/node/state-lock.ts';
import { kernelFileLockIsAvailable } from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('node-lock-cancel-');
  return root;
}
test('a cancelled claim never starts an action or creates a lock', async () => {
  const stateRoot = await fixture();
  const signal = AbortSignal.abort(new Error('cancelled'));
  let calls = 0;
  await expect(
    withNodeStateLock({ stateRoot, name: 'example', signal }, async () => {
      calls += 1;
    }),
  ).rejects.toThrow('cancelled');
  expect(calls).toBe(0);
  expect(await Bun.file(nodeStateLockFile(stateRoot, 'example')).exists()).toBe(false);
});
test('cancellation cannot interrupt an action already writing; its lock is released afterwards', async () => {
  const stateRoot = await fixture();
  const lifetime = new AbortController();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const running = withNodeStateLock(
    { stateRoot, name: 'example', signal: lifetime.signal },
    async () => {
      entered.resolve();
      await finish.promise;
      return 'written';
    },
  );
  await entered.promise;
  lifetime.abort();
  const file = nodeStateLockFile(stateRoot, 'example');
  expect(await kernelFileLockIsAvailable(file)).toBe(false);
  finish.resolve();
  expect(await running).toBe('written');
  expect(await kernelFileLockIsAvailable(file)).toBe(true);
  expect(
    await withNodeStateLock({ stateRoot, name: 'example' }, async () => 'next'),
  ).toBe('next');
});
