import { expect, test } from 'bun:test';
import { chmod, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ensureRuntimeRoot, RUNTIME_ROOT_MODE } from '../src/engine/layout.ts';

/*
 * The runtime root a release makes when the deployment has none, and the one it finds. Who else
 * may enter it is given at activation (`adoptDeploymentAccess`); making the root never decides it.
 */

const roots = temporaryRoots();

test('a missing runtime root is made for its owner and group alone', async () => {
  const runtimeRoot = path.join(await roots('runtime-root-'), 'deep', 'app');
  await ensureRuntimeRoot(runtimeRoot);
  expect((await stat(runtimeRoot)).mode & 0o7777).toBe(RUNTIME_ROOT_MODE);
  expect(RUNTIME_ROOT_MODE).toBe(0o750);
});

test('an existing runtime root keeps the mode an activation gave it', async () => {
  const runtimeRoot = path.join(await roots('runtime-root-'), 'app');
  await mkdir(runtimeRoot);
  await chmod(runtimeRoot, 0o710);
  await ensureRuntimeRoot(runtimeRoot);
  expect((await stat(runtimeRoot)).mode & 0o7777).toBe(0o710);
});
