import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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

test('past its size the cache is emptied after an install, by the last one that used it, and after a failed one', async () => {
  const root = await tempRoot('operator-install-size-');
  const lockfileDigest = 'a'.repeat(64);
  const limitBytes = 1_048_576;
  const install = (bytes: number, until?: Promise<void>) =>
    withOperatorInstallCache({ root, lockfileDigest, limitBytes }, async (cache) => {
      const name = crypto.randomUUID();
      await writeFile(path.join(cache.packages, name), new Uint8Array(bytes).fill(1));
      await until;
      return name;
    });
  const held = async () => (await readdir(root)).toSorted();
  const generations = async () =>
    JSON.parse(await readFile(path.join(root, 'generations.json'), 'utf8')).lockfiles;

  /* Within the limit everything stays. */
  const kept = await install(300_000);
  expect(await readdir(path.join(root, 'bun'))).toEqual([kept]);
  expect(await generations()).toEqual([lockfileDigest]);

  /* Over it, but another install is still reading its packages. */
  const released = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const running = withOperatorInstallCache(
    { root, lockfileDigest, limitBytes },
    async (cache) => {
      started.resolve();
      await released.promise;
      expect(existsSync(path.join(cache.packages, kept))).toBe(true);
    },
  );
  await started.promise;
  await install(1_000_000);
  expect(await readdir(path.join(root, 'bun'))).toHaveLength(2);
  released.resolve();
  await running;
  expect(await held()).toEqual(['.lock', 'generations.json', 'tmp']);
  expect(await generations()).toEqual([]);

  /* A failed install says why it failed, and leaves no more than the limit either. */
  await expect(
    withOperatorInstallCache({ root, lockfileDigest, limitBytes }, async (cache) => {
      await writeFile(
        path.join(cache.packages, 'half'),
        new Uint8Array(2_000_000).fill(1),
      );
      throw new Error('no space left');
    }),
  ).rejects.toThrow('no space left');
  expect(await held()).toEqual(['.lock', 'generations.json', 'tmp']);
});
