import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseBuildCache } from '../src/contract/adapters.ts';
import { restoreBuildCaches, saveBuildCaches } from '../src/engine/build-cache.ts';

const tempRoot = temporaryRoots();

/** One release root after another, sharing a state root, as a node has them. */
async function node(restore: ReleaseBuildCache['restore']) {
  const root = await tempRoot('build-cache-nearest-');
  const stateRoot = path.join(root, 'state');
  const cache: ReleaseBuildCache = {
    id: 'frontend-next',
    candidatePath: 'frontend/.next/cache',
    statePath: 'build-cache/frontend-next',
    keyFiles: ['bun.lock'],
    ...(restore ? { restore } : {}),
  };
  const project = { buildCaches: [cache] };
  let generation = 0;
  /* A release whose lockfile says `lock`, and whose build writes `output` into its cache. */
  const release = async (lock: string, output: string) => {
    generation += 1;
    const releaseRoot = path.join(root, `release-${generation}`);
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), lock);
    const outcome = await restoreBuildCaches(project, releaseRoot, stateRoot, []);
    const cacheDir = path.join(releaseRoot, cache.candidatePath);
    const warmedWith = await readFile(path.join(cacheDir, 'entry'), 'utf8').catch(
      () => null,
    );
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(cacheDir, 'entry'), output);
    await saveBuildCaches(project, releaseRoot, stateRoot, []);
    return { outcome, warmedWith };
  };
  const entries = async () =>
    (await readdir(path.join(stateRoot, cache.statePath))).filter((name) =>
      /^[a-f0-9]{64}$/.test(name),
    );
  return { release, entries };
}

describe('a build cache miss', () => {
  test('restores the nearest earlier entry when the cache declares it, and says so', async () => {
    const host = await node('nearest');
    await host.release('lock-1', 'first build');
    const changed = await host.release('lock-2', 'second build');

    expect(changed.warmedWith).toBe('first build');
    expect(changed.outcome).toHaveLength(1);
    expect(changed.outcome[0]?.hit).toBe(false);
    expect(changed.outcome[0]?.restoredFrom).toMatch(/^[a-f0-9]{64}$/);
    /* The new key is saved and one earlier entry is kept to restore from next time. */
    expect(await host.entries()).toHaveLength(2);

    const third = await host.release('lock-3', 'third build');
    expect(third.warmedWith).toBe('second build');
    expect(await host.entries()).toHaveLength(2);
  });

  test('builds cold and keeps one entry when the cache is exact, as before', async () => {
    const host = await node(undefined);
    await host.release('lock-1', 'first build');
    const changed = await host.release('lock-2', 'second build');

    expect(changed.warmedWith).toBeNull();
    expect(changed.outcome).toEqual([{ id: 'frontend-next', hit: false }]);
    expect(await host.entries()).toHaveLength(1);
  });

  test('an exact hit is still a hit', async () => {
    const host = await node('nearest');
    await host.release('lock-1', 'first build');
    const same = await host.release('lock-1', 'rebuilt');
    expect(same.outcome).toEqual([
      {
        id: 'frontend-next',
        hit: true,
        restore: { transfer: 'copied', files: 1, bytes: 11 },
      },
    ]);
    expect(same.warmedWith).toBe('first build');
  });
});
