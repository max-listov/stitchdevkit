import { expect, test } from 'bun:test';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  describeLaunchServicesFailure,
  swapAppBundle,
} from '../src/desktop-dev/bundle-swap.ts';

const tempRoot = temporaryRoots();

/*
 * A bundle swap asks LaunchServices to forget the old registration and register the new bundle.
 * A step it refuses does not undo a swap that already happened, and it is not swallowed either:
 * the result carries each refusal by step and bundle, and the runner logs it.
 */
test('a LaunchServices step that fails does not stop the swap, and is returned by name', async () => {
  const root = await tempRoot('desktop-dev-swap-ls-');
  const appPath = path.join(root, 'Studio Dev.app');
  const stagedPath = `${appPath}.staged`;
  await mkdir(appPath, { recursive: true });
  await writeFile(path.join(appPath, 'ver'), 'v3');
  await mkdir(stagedPath, { recursive: true });
  await writeFile(path.join(stagedPath, 'ver'), 'v4');
  const unregistered = await swapAppBundle(appPath, {
    exists: async (target) => (await stat(target).catch(() => null)) !== null,
    rename,
    remove: (target) => rm(target, { recursive: true, force: true }),
    forgetRegistration: async () => {},
    registerBundle: async () => {
      throw new Error('lsregister exited 1');
    },
  });
  expect(await readFile(path.join(appPath, 'ver'), 'utf8')).toBe('v4');
  expect(unregistered).toEqual({
    status: 'swapped',
    launchServicesFailures: [
      {
        step: 'register',
        bundlePath: appPath,
        cause: new Error('lsregister exited 1'),
      },
    ],
  });
  if (unregistered.status !== 'swapped') throw new Error('expected a swap');
  expect(unregistered.launchServicesFailures.map(describeLaunchServicesFailure)).toEqual([
    `LaunchServices could not register ${appPath}: lsregister exited 1`,
  ]);
});
