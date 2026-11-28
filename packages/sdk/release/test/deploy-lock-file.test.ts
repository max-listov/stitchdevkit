import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertReleaseAdmissionIdle } from '../src/engine/gc-control.ts';
import { DEPLOY_LOCK_NAME, deployLockFile } from '../src/engine/layout.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();

test('the deploy lock is one file name on disk, shared with the remote scripts that take it with flock(1)', () => {
  expect(DEPLOY_LOCK_NAME).toBe('.deploy.lock');
  expect(deployLockFile('/srv/runtime')).toBe('/srv/runtime/.deploy.lock');
});

test('a deploy holding the lock is what maintenance yields to, through the same file', async () => {
  const root = await tempRoot('deploy-lock-file-');
  await assertReleaseAdmissionIdle(root);
  await withKernelFileLock(deployLockFile(root), async () => {
    await expect(assertReleaseAdmissionIdle(root)).rejects.toThrow();
  });
  await assertReleaseAdmissionIdle(root);
});
