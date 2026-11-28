import { describe, expect, test } from 'bun:test';
import {
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseBuildCache } from '../src/contract/adapters.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { restoreBuildCaches, saveBuildCaches } from '../src/engine/build-cache.ts';
import {
  BUILD_CACHE_ENTRIES_FILE,
  entryIsUnchanged,
  linkCacheTree,
} from '../src/engine/build-cache-transfer.ts';

import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const cache: ReleaseBuildCache = {
  id: 'frontend-next',
  candidatePath: 'frontend/.next/cache',
  statePath: 'build-cache/frontend-next',
  keyFiles: ['bun.lock'],
  restore: 'nearest',
  transfer: 'link',
};
const project = { buildCaches: [cache] };

/** A node: a state root, and release roots made one after another beside it. */
async function node() {
  const root = await tempRoot('build-cache-moves-');
  const stateRoot = path.join(root, 'state');
  let generation = 0;
  const candidate = async (lock: string) => {
    generation += 1;
    const releaseRoot = path.join(root, `release-${generation}`);
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, 'bun.lock'), lock);
    return { releaseRoot, cacheDir: path.join(releaseRoot, cache.candidatePath) };
  };
  const entries = async () =>
    (await readdir(path.join(stateRoot, cache.statePath), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(stateRoot, cache.statePath, entry.name));
  /** A first release that builds cold and saves `files` as its cache. */
  const seed = async (lock: string, files: Record<string, string>) => {
    const first = await candidate(lock);
    await restoreBuildCaches(project, first.releaseRoot, stateRoot, []);
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(first.cacheDir, name)), { recursive: true });
      /* A file is replaced, not written where it lies: the restored one is shared with its entry. */
      await rm(path.join(first.cacheDir, name), { force: true });
      await writeFile(path.join(first.cacheDir, name), text);
    }
    return await saveBuildCaches(project, first.releaseRoot, stateRoot, []);
  };
  return { stateRoot, candidate, entries, seed };
}

describe('a build cache declared `transfer: link` reaches the build and the node state without its bytes written again', () => {
  test('a save links the candidate cache into the node state, and the candidate keeps it', async () => {
    const host = await node();
    const first = await host.candidate('lock-1');
    await mkdir(path.join(first.cacheDir, 'deep'), { recursive: true });
    await writeFile(path.join(first.cacheDir, 'pack'), 'compiled');
    await writeFile(path.join(first.cacheDir, 'deep/index'), 'idx');

    const saved = await saveBuildCaches(project, first.releaseRoot, host.stateRoot, []);

    expect(saved).toEqual([
      { id: 'frontend-next', save: { transfer: 'linked', files: 2, bytes: 11 } },
    ]);
    const [entry] = await host.entries();
    expect(entry).toBeDefined();
    /* One file under two names: nothing was written, and the release still has its cache. */
    expect((await stat(path.join(entry ?? '', 'pack'))).ino).toBe(
      (await stat(path.join(first.cacheDir, 'pack'))).ino,
    );
    expect(
      await entryIsUnchanged(path.dirname(entry ?? ''), path.basename(entry ?? '')),
    ).toEqual({ status: 'unchanged' });
  });

  test('a cache that declares no transfer is copied both ways, as before', async () => {
    const host = await node();
    const declared: ReleaseBuildCache = { ...cache, transfer: 'copy' };
    const copying = { buildCaches: [declared] };
    const first = await host.candidate('lock-1');
    await mkdir(first.cacheDir, { recursive: true });
    await writeFile(path.join(first.cacheDir, 'pack'), 'compiled');
    const saved = await saveBuildCaches(copying, first.releaseRoot, host.stateRoot, []);
    expect(saved[0]?.save).toEqual({ transfer: 'copied', files: 1, bytes: 8 });
    const [entry] = await host.entries();
    expect((await stat(path.join(entry ?? '', 'pack'))).ino).not.toBe(
      (await stat(path.join(first.cacheDir, 'pack'))).ino,
    );

    const second = await host.candidate('lock-1');
    const restored = await restoreBuildCaches(
      copying,
      second.releaseRoot,
      host.stateRoot,
      [],
    );
    expect(restored[0]?.restore).toEqual({ transfer: 'copied', files: 1, bytes: 8 });
    /* A copied candidate shares nothing: a write into its file leaves the entry and its hit. */
    await appendFile(path.join(second.cacheDir, 'pack'), ' torn');
    const third = await host.candidate('lock-1');
    expect(
      (await restoreBuildCaches(copying, third.releaseRoot, host.stateRoot, []))[0]?.hit,
    ).toBe(true);
    expect(await readFile(path.join(third.cacheDir, 'pack'), 'utf8')).toBe('compiled');
  });

  test('a restore links the saved files and writes none', async () => {
    const host = await node();
    await host.seed('lock-1', { pack: 'compiled', 'deep/index': 'idx' });
    const [entry] = await host.entries();
    const second = await host.candidate('lock-1');

    const outcome = await restoreBuildCaches(
      project,
      second.releaseRoot,
      host.stateRoot,
      [],
    );

    expect(outcome).toEqual([
      {
        id: 'frontend-next',
        hit: true,
        restore: { transfer: 'linked', files: 2, bytes: 11 },
      },
    ]);
    expect(await readFile(path.join(second.cacheDir, 'deep/index'), 'utf8')).toBe('idx');
    expect((await stat(path.join(second.cacheDir, 'pack'))).ino).toBe(
      (await stat(path.join(entry ?? '', 'pack'))).ino,
    );
  });

  test('a build that adds, replaces and removes cache files leaves the saved entry as it was saved', async () => {
    const host = await node();
    await host.seed('lock-1', { pack: 'compiled', old: 'stale' });
    const [entry] = await host.entries();
    const second = await host.candidate('lock-1');
    await restoreBuildCaches(project, second.releaseRoot, host.stateRoot, []);

    /* As a build writes: a new file, a file replaced by a rename over it, a file deleted. */
    await writeFile(path.join(second.cacheDir, 'new'), 'fresh');
    await rm(path.join(second.cacheDir, 'pack'));
    await writeFile(path.join(second.cacheDir, 'pack'), 'recompiled');
    await rm(path.join(second.cacheDir, 'old'));

    expect(await readFile(path.join(entry ?? '', 'pack'), 'utf8')).toBe('compiled');
    expect(await readFile(path.join(entry ?? '', 'old'), 'utf8')).toBe('stale');
    expect(
      await entryIsUnchanged(path.dirname(entry ?? ''), path.basename(entry ?? '')),
    ).toEqual({
      status: 'unchanged',
    });
  });

  test('a failed build that wrote into a cache file where it lay costs the entry, never a later build', async () => {
    const host = await node();
    await host.seed('lock-1', { pack: 'compiled' });
    const failed = await host.candidate('lock-1');
    await restoreBuildCaches(project, failed.releaseRoot, host.stateRoot, []);
    /* The build appends to the file it was given and then fails: nothing is saved. */
    await appendFile(path.join(failed.cacheDir, 'pack'), ' and half of the next');

    const next = await host.candidate('lock-1');
    const outcome = await restoreBuildCaches(
      project,
      next.releaseRoot,
      host.stateRoot,
      [],
    );

    expect(outcome).toEqual([{ id: 'frontend-next', hit: false }]);
    expect(await lstat(next.cacheDir).catch(() => null)).toBeNull();
    expect(await host.entries()).toEqual([]);
  });

  test('a changed exact entry falls back to an earlier one that is intact', async () => {
    const host = await node();
    await host.seed('lock-1', { pack: 'first' });
    await host.seed('lock-2', { pack: 'second' });
    expect(await host.entries()).toHaveLength(2);
    const failed = await host.candidate('lock-2');
    await restoreBuildCaches(project, failed.releaseRoot, host.stateRoot, []);
    await appendFile(path.join(failed.cacheDir, 'pack'), ' torn');

    const next = await host.candidate('lock-2');
    const outcome = await restoreBuildCaches(
      project,
      next.releaseRoot,
      host.stateRoot,
      [],
    );

    expect(outcome[0]?.hit).toBe(false);
    expect(outcome[0]?.restoredFrom).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(path.join(next.cacheDir, 'pack'), 'utf8')).toBe('first');
  });

  test('an entry saved before manifests existed is copied once and linked from then on', async () => {
    const host = await node();
    await host.seed('lock-1', { pack: 'compiled' });
    const [entry] = await host.entries();
    await rm(path.join(path.dirname(entry ?? ''), BUILD_CACHE_ENTRIES_FILE));

    const second = await host.candidate('lock-1');
    const copied = await restoreBuildCaches(
      project,
      second.releaseRoot,
      host.stateRoot,
      [],
    );
    expect(copied[0]?.restore).toEqual({ transfer: 'copied', files: 1, bytes: 8 });
    expect((await stat(path.join(second.cacheDir, 'pack'))).ino).not.toBe(
      (await stat(path.join(entry ?? '', 'pack'))).ino,
    );

    const third = await host.candidate('lock-1');
    const linked = await restoreBuildCaches(
      project,
      third.releaseRoot,
      host.stateRoot,
      [],
    );
    expect(linked[0]?.restore?.transfer).toBe('linked');
  });

  test('files a cache declares written in place are copied each way, and a failed build that appended to one changes no saved entry', async () => {
    const declared: ReleaseBuildCache = {
      ...cache,
      writtenInPlace: ['**/LOG', 'CURRENT'],
    };
    const appending = { buildCaches: [declared] };
    const host = await node();
    const first = await host.candidate('lock-1');
    await mkdir(path.join(first.cacheDir, 'db'), { recursive: true });
    await writeFile(path.join(first.cacheDir, 'db/000001.sst'), 'table one');
    await writeFile(path.join(first.cacheDir, 'db/LOG'), 'opened\n');
    await writeFile(path.join(first.cacheDir, 'CURRENT'), 'MANIFEST-1\n');

    const saved = await saveBuildCaches(appending, first.releaseRoot, host.stateRoot, []);
    /* Three files kept, two of them copied because the build writes them where they lie. */
    expect(saved[0]?.save).toEqual({
      transfer: 'linked',
      files: 3,
      bytes: 27,
      inPlace: { files: 2, bytes: 18 },
    });
    const [entry] = await host.entries();
    const inode = async (root: string, name: string) =>
      (await stat(path.join(root, name))).ino;
    expect(await inode(entry ?? '', 'db/000001.sst')).toBe(
      await inode(first.cacheDir, 'db/000001.sst'),
    );
    for (const own of ['db/LOG', 'CURRENT'])
      expect(await inode(entry ?? '', own)).not.toBe(await inode(first.cacheDir, own));

    /* The next build is handed its own LOG and CURRENT, appends to them, adds a table and fails. */
    const failed = await host.candidate('lock-1');
    const restored = await restoreBuildCaches(
      appending,
      failed.releaseRoot,
      host.stateRoot,
      [],
    );
    expect(restored[0]).toEqual({
      id: 'frontend-next',
      hit: true,
      restore: {
        transfer: 'linked',
        files: 3,
        bytes: 27,
        inPlace: { files: 2, bytes: 18 },
      },
    });
    await appendFile(path.join(failed.cacheDir, 'db/LOG'), 'compacting\n');
    await appendFile(path.join(failed.cacheDir, 'CURRENT'), 'MANIFEST-2\n');
    await writeFile(path.join(failed.cacheDir, 'db/000002.sst'), 'table two');

    expect(await readFile(path.join(entry ?? '', 'db/LOG'), 'utf8')).toBe('opened\n');
    expect(
      await entryIsUnchanged(path.dirname(entry ?? ''), path.basename(entry ?? '')),
    ).toEqual({ status: 'unchanged' });
    const next = await host.candidate('lock-1');
    expect(
      (await restoreBuildCaches(appending, next.releaseRoot, host.stateRoot, []))[0]?.hit,
    ).toBe(true);
    expect(await readFile(path.join(next.cacheDir, 'CURRENT'), 'utf8')).toBe(
      'MANIFEST-1\n',
    );

    /* The same build over the same cache without the declaration costs the entry its place. */
    const bare = await node();
    const seeded = await bare.candidate('lock-1');
    await mkdir(path.join(seeded.cacheDir, 'db'), { recursive: true });
    await writeFile(path.join(seeded.cacheDir, 'db/LOG'), 'opened\n');
    await saveBuildCaches(project, seeded.releaseRoot, bare.stateRoot, []);
    const torn = await bare.candidate('lock-1');
    await restoreBuildCaches(project, torn.releaseRoot, bare.stateRoot, []);
    await appendFile(path.join(torn.cacheDir, 'db/LOG'), 'compacting\n');
    const after = await bare.candidate('lock-1');
    expect(
      await restoreBuildCaches(project, after.releaseRoot, bare.stateRoot, []),
    ).toEqual([{ id: 'frontend-next', hit: false }]);
    expect(await bare.entries()).toEqual([]);
  });

  test('written-in-place files are declared only on a linked cache', async () => {
    const fixture = await createReleaseFixture();
    const declaring = (transfer: 'copy' | 'link') =>
      ReleaseProjectSchema.parse({
        ...fixture.options.project,
        buildCaches: [{ ...cache, transfer, writtenInPlace: ['**/LOG'] }],
      });
    expect(() => declaring('copy')).toThrow(
      /frontend-next declares writtenInPlace and is copied/,
    );
    expect(declaring('link').buildCaches[0]?.writtenInPlace).toEqual(['**/LOG']);
    /* A glob that can name no file of the cache is refused where it is declared. */
    for (const outside of ['/var/cache/LOG', '../LOG', 'db/../../LOG', 'db\\LOG'])
      expect(() =>
        ReleaseProjectSchema.parse({
          ...fixture.options.project,
          buildCaches: [{ ...cache, writtenInPlace: [outside] }],
        }),
      ).toThrow(/a written-in-place glob is a path relative to the cache/);
  });

  test('a written-in-place file stays its own across a nearest restore, a single-file cache and another volume', async () => {
    const declared: ReleaseBuildCache = { ...cache, writtenInPlace: ['**/LOG'] };
    const appending = { buildCaches: [declared] };
    const host = await node();
    const first = await host.candidate('lock-1');
    await mkdir(first.cacheDir, { recursive: true });
    await writeFile(path.join(first.cacheDir, 'pack'), 'compiled');
    await writeFile(path.join(first.cacheDir, 'LOG'), 'opened\n');
    await saveBuildCaches(appending, first.releaseRoot, host.stateRoot, []);
    const [earlier] = await host.entries();

    /* A changed lockfile is warmed from the earlier entry: the build appends to its own LOG. */
    const second = await host.candidate('lock-2');
    const warmed = await restoreBuildCaches(
      appending,
      second.releaseRoot,
      host.stateRoot,
      [],
    );
    expect(warmed[0]?.hit).toBe(false);
    expect(warmed[0]?.restore).toEqual({
      transfer: 'linked',
      files: 2,
      bytes: 15,
      inPlace: { files: 1, bytes: 7 },
    });
    await appendFile(path.join(second.cacheDir, 'LOG'), 'compacting\n');
    expect(await readFile(path.join(earlier ?? '', 'LOG'), 'utf8')).toBe('opened\n');
    await saveBuildCaches(appending, second.releaseRoot, host.stateRoot, []);
    for (const entry of await host.entries())
      expect(await entryIsUnchanged(path.dirname(entry), path.basename(entry))).toEqual({
        status: 'unchanged',
      });

    /* A cache that is one file is asked by its own name. */
    const root = await tempRoot('build-cache-one-file-');
    await writeFile(path.join(root, 'LOG'), 'opened\n');
    const named = (relative: string) => relative === 'LOG';
    expect(
      await linkCacheTree(
        path.join(root, 'LOG'),
        path.join(root, 'copy'),
        undefined,
        named,
      ),
    ).toEqual({
      transfer: 'linked',
      files: 1,
      bytes: 7,
      inPlace: { files: 1, bytes: 7 },
    });
    expect((await stat(path.join(root, 'copy'))).ino).not.toBe(
      (await stat(path.join(root, 'LOG'))).ino,
    );

    /* Across volumes every file is copied, and the named ones are still counted apart. */
    await mkdir(path.join(root, 'entry'));
    await writeFile(path.join(root, 'entry/pack'), 'compiled');
    await writeFile(path.join(root, 'entry/LOG'), 'opened\n');
    expect(
      await linkCacheTree(
        path.join(root, 'entry'),
        path.join(root, 'elsewhere'),
        () =>
          Promise.reject(
            Object.assign(new Error('cross-device link'), { code: 'EXDEV' }),
          ),
        named,
      ),
    ).toEqual({
      transfer: 'copied',
      files: 2,
      bytes: 15,
      inPlace: { files: 1, bytes: 7 },
    });
  });

  test('a file that cannot be linked is copied, and the transfer says so', async () => {
    const root = await tempRoot('build-cache-volumes-');
    await mkdir(path.join(root, 'entry'));
    await writeFile(path.join(root, 'entry/pack'), 'compiled');
    await writeFile(path.join(root, 'entry/index'), 'idx');
    /* What the kernel answers when the two places are on different volumes. */
    const otherVolume = () =>
      Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }));

    const transfer = await linkCacheTree(
      path.join(root, 'entry'),
      path.join(root, 'cache'),
      otherVolume,
    );

    expect(transfer).toEqual({ transfer: 'copied', files: 2, bytes: 11 });
    expect(await readFile(path.join(root, 'cache/pack'), 'utf8')).toBe('compiled');
    expect((await stat(path.join(root, 'cache/pack'))).ino).not.toBe(
      (await stat(path.join(root, 'entry/pack'))).ino,
    );
    await expect(
      linkCacheTree(path.join(root, 'entry'), path.join(root, 'refused'), () =>
        Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
      ),
    ).rejects.toThrow('denied');
  });
});
