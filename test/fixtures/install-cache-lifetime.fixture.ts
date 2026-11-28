import path from 'node:path';
import { createInstallCacheOwner } from './install-cache-owner.ts';
import { spawnUnderTest, stopProcessGroup } from './run-process.ts';

const report = Bun.env.DEVKIT_CACHE_LIFETIME_REPORT;
if (!report) throw new Error('cache lifetime fixture needs its report path');
const owner = await createInstallCacheOwner();
const first = await owner.nextTest();
await Bun.write(path.join(first, 'private-canary'), 'first-test-only');
const child = spawnUnderTest(['/bin/sleep', '300'], {
  env: { ...Bun.env, BUN_INSTALL_CACHE_DIR: first },
  stdin: 'ignore',
  stdout: 'ignore',
  stderr: 'ignore',
});
try {
  const second = await owner.nextTest();
  if (
    first === second ||
    (await Bun.file(path.join(first, 'private-canary')).exists()) ||
    (await Bun.file(path.join(second, 'private-canary')).exists())
  )
    throw new Error('cache isolation failed');
  process.kill(child.pid, 0);
  await Bun.write(
    report,
    JSON.stringify({ pid: child.pid, caches: [first, second], ownerRoot: owner.root }),
  );
  if (Bun.env.DEVKIT_CACHE_LIFETIME_FAIL === '1')
    throw new Error('intentional-cache-fixture-failure');
} finally {
  await owner.release();
  await child.exited;
  await stopProcessGroup(child);
}
