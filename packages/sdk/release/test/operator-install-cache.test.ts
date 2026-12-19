import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runManagedFrozenInstall } from '../src/build/managed-install.ts';
import { withOperatorInstallCache } from '../src/build/operator-install-cache.ts';

const tempRoot = temporaryRoots();
const options = {
  timeoutMs: 60_000,
  maxOutputBytes: 1_048_576,
  onOutput: async () => {},
};
/** A proxy nobody listens on: an install that has to download anything fails. */
const OFFLINE = { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' };

async function project(): Promise<string> {
  const root = await tempRoot('operator-install-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ private: true, dependencies: { 'is-number': '7.0.0' } }),
  );
  const locked = await runProcess(
    [process.execPath, 'install', '--lockfile-only'],
    root,
    {
      environmentWith: { BUN_INSTALL_CACHE_DIR: path.join(root, '.fixture-cache') },
      timeoutMs: 115_000,
    },
  );
  expect(locked.exitCode, locked.stderr).toBe(0);
  return root;
}

async function copyOf(source: string): Promise<string> {
  const root = await tempRoot('operator-install-copy-');
  for (const file of ['package.json', 'bun.lock'])
    await writeFile(path.join(root, file), await readFile(path.join(source, file)));
  return root;
}

test('a second release with the same lockfile installs from the cache the first one kept, without the network', async () => {
  const cacheRoot = await tempRoot('operator-install-cache-');
  const first = await project();
  await runManagedFrozenInstall({
    ...options,
    scratchRoot: first,
    install: { boundaries: [first] },
    operatorCache: { root: cacheRoot },
  });
  expect(existsSync(path.join(first, 'node_modules/is-number/index.js'))).toBe(true);

  const second = await copyOf(first);
  await runManagedFrozenInstall({
    ...options,
    scratchRoot: second,
    install: { boundaries: [second] },
    operatorCache: { root: cacheRoot },
    env: OFFLINE,
  });
  expect(existsSync(path.join(second, 'node_modules/is-number/index.js'))).toBe(true);
  const generations = JSON.parse(
    await readFile(path.join(cacheRoot, 'generations.json'), 'utf8'),
  );
  expect(generations.lockfiles).toHaveLength(1);

  /* The same install with a cache nobody kept has to download, and cannot. */
  const third = await copyOf(first);
  await expect(
    runManagedFrozenInstall({
      ...options,
      scratchRoot: third,
      install: { boundaries: [third] },
      operatorCache: { root: await tempRoot('operator-install-empty-') },
      env: OFFLINE,
    }),
  ).rejects.toThrow('managed-install-command-failed');
}, 240_000);

test('past its lockfile generations the cache starts again, and never while an install holds it', async () => {
  const root = await tempRoot('operator-install-generations-');
  const digest = (n: number) => n.toString(16).padStart(64, '0');
  await mkdir(path.join(root, 'bun'), { recursive: true });
  await writeFile(path.join(root, 'bun', 'kept-package'), 'x');
  await writeFile(
    path.join(root, 'generations.json'),
    JSON.stringify({
      schema: 'operator-install-cache/v1',
      lockfiles: Array.from({ length: 8 }, (_, n) => digest(n)),
    }),
  );
  const generations = async () =>
    JSON.parse(await readFile(path.join(root, 'generations.json'), 'utf8')).lockfiles;

  /* An install of a known lockfile adds no generation. */
  await withOperatorInstallCache({ root, lockfileDigest: digest(3) }, async () => {});
  expect(await generations()).toHaveLength(8);

  /* A ninth lockfile while another install holds the cache: the reset waits for an idle cache. */
  const released = Promise.withResolvers<void>();
  const holding = withOperatorInstallCache(
    { root, lockfileDigest: digest(3) },
    () => released.promise,
  );
  const held = Promise.withResolvers<void>();
  const holder = withOperatorInstallCache(
    { root, lockfileDigest: digest(3) },
    async () => {
      held.resolve();
      await released.promise;
    },
  );
  await held.promise;
  await withOperatorInstallCache({ root, lockfileDigest: digest(100) }, async (cache) => {
    expect(existsSync(path.join(cache.packages, 'kept-package'))).toBe(true);
  });
  expect(await generations()).toHaveLength(8);
  released.resolve();
  await Promise.all([holding, holder]);

  /* The same ninth lockfile on an idle cache starts it again. */
  await withOperatorInstallCache({ root, lockfileDigest: digest(100) }, async (cache) => {
    expect(existsSync(path.join(cache.packages, 'kept-package'))).toBe(false);
  });
  expect(await generations()).toEqual([digest(100)]);
  expect(
    (await Array.fromAsync(new Bun.Glob('.retired-*').scan({ cwd: root, dot: true })))
      .length,
  ).toBe(0);
});
