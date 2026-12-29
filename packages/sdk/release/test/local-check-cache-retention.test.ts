import { describe, expect, test } from 'bun:test';
import {
  lstat,
  lutimes,
  mkdir,
  readdir,
  realpath,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  applyLocalCheckCacheRetention,
  holdLocalCheckState,
  LOCAL_CHECK_CACHE_MAX_AGE_MS,
  LocalCheckCachePlanRefused,
  localCheckLockFile,
  planLocalCheckCacheRetention,
} from '../src/runner/local-check-cache.ts';

const temporary = temporaryRoots();
const HOUR = 3_600_000;
const idle = async () => [];

/** Every node of a tree with the given age, the root included, without following a link. */
async function age(target: string, hours: number): Promise<void> {
  const when = new Date(Date.now() - hours * HOUR);
  const stats = await lstat(target);
  if (stats.isDirectory())
    for (const name of await readdir(target)) await age(path.join(target, name), hours);
  await lutimes(target, when, when);
}

/** The fixture's paths and their allocated bytes on the filesystem running the test. */
async function snapshot(root: string) {
  const lines: string[] = [];
  let allocatedBytes = 0;
  const walk = async (target: string) => {
    const stats = await lstat(target);
    allocatedBytes += stats.blocks * 512;
    lines.push(
      `${path.relative(root, target)} ${stats.isDirectory() ? 'd' : stats.isSymbolicLink() ? 'l' : 'f'} ${stats.size} ${stats.mtimeMs}`,
    );
    if (stats.isDirectory())
      for (const name of (await readdir(target)).sort())
        await walk(path.join(target, name));
  };
  await walk(root);
  return { lines, allocatedBytes };
}

/** A cache root as a node accumulates it, with one entry of every kind the owner meets. */
async function cacheRoot() {
  const base = await temporary('local-check-cache-');
  const root = path.join(base, 'local-check');
  const outside = path.join(base, 'outside');
  await mkdir(path.join(outside, 'keep'), { recursive: true });
  await writeFile(path.join(outside, 'keep/precious'), 'not the cache\n');
  const old = path.join(root, 'old-project');
  await mkdir(path.join(old, 'prepare-cache/key-a/node_modules'), { recursive: true });
  await writeFile(
    path.join(old, 'prepare-cache/key-a/node_modules/big'),
    'x'.repeat(8192),
  );
  await symlink(outside, path.join(old, 'escape'));
  await age(old, 100);
  await mkdir(path.join(root, 'fresh-project/prepare-cache'), { recursive: true });
  await writeFile(path.join(root, 'fresh-project/prepare-cache/entry'), 'recent\n');
  await symlink(outside, path.join(root, 'link-project'));
  await writeFile(path.join(root, 'stray-file'), 'not a project\n');
  await mkdir(path.join(root, 'Not_A_Project'));
  await age(path.join(root, 'Not_A_Project'), 100);
  await mkdir(path.join(root, '.removing-gone-project-1'));
  await writeFile(path.join(root, '.removing-gone-project-1/rest'), 'rest\n');
  return { base, root, old, outside };
}

const verdicts = (plan: Awaited<ReturnType<typeof planLocalCheckCacheRetention>>) =>
  Object.fromEntries(
    plan.entries.map((entry) => [entry.name, [entry.verdict, entry.reason]]),
  );

describe('local-check cache retention', () => {
  test('a plan names every entry, judges by the last use and changes nothing', async () => {
    const { root, old } = await cacheRoot();
    const before = await snapshot(root);

    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });

    expect(plan.maxAgeMs).toBe(LOCAL_CHECK_CACHE_MAX_AGE_MS);
    expect(verdicts(plan)).toEqual({
      '.removing-gone-project-1': ['expired', null],
      'fresh-project': ['fresh', null],
      'link-project': ['refused', 'symlink'],
      Not_A_Project: ['refused', 'unrecognized-name'],
      'old-project': ['expired', null],
      'stray-file': ['refused', 'not-a-directory'],
    });
    expect(plan.entries.find((entry) => entry.name === 'old-project')?.bytes).toBe(
      (await snapshot(old)).allocatedBytes,
    );
    expect(await snapshot(root)).toEqual(before);
  });

  test('apply removes only what expired and never follows a link out of the cache', async () => {
    const { root, old, outside } = await cacheRoot();
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    const oldBytes = (await snapshot(old)).allocatedBytes;
    const removingBytes = (await snapshot(path.join(root, '.removing-gone-project-1')))
      .allocatedBytes;

    const receipt = await applyLocalCheckCacheRetention(plan, {
      root,
      processPaths: idle,
    });

    expect(
      Object.fromEntries(receipt.entries.map((entry) => [entry.name, entry.outcome])),
    ).toEqual({
      '.removing-gone-project-1': 'removed',
      'fresh-project': 'kept',
      'link-project': 'kept',
      Not_A_Project: 'kept',
      'old-project': 'removed',
      'stray-file': 'kept',
    });
    expect(receipt.removedBytes).toBe(oldBytes + removingBytes);
    expect((await readdir(root)).sort()).toEqual(
      ['.locks', 'Not_A_Project', 'fresh-project', 'link-project', 'stray-file'].sort(),
    );
    expect(await Bun.file(path.join(outside, 'keep/precious')).text()).toBe(
      'not the cache\n',
    );
  });

  test('a plan that was changed, or is for another root, is refused before anything is touched', async () => {
    const { root } = await cacheRoot();
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    const before = await snapshot(root);
    const widened = {
      ...plan,
      entries: plan.entries.map((entry) => ({ ...entry, verdict: 'expired' })),
    };

    await expect(
      applyLocalCheckCacheRetention(widened, { root, processPaths: idle }),
    ).rejects.toThrow(/the plan was changed after it was made/);
    await expect(
      applyLocalCheckCacheRetention(plan, {
        root: path.join(root, 'fresh-project'),
        processPaths: idle,
      }),
    ).rejects.toBeInstanceOf(LocalCheckCachePlanRefused);
    await expect(
      applyLocalCheckCacheRetention(
        { ...plan, maxAgeMs: 0 },
        { root, processPaths: idle },
      ),
    ).rejects.toThrow(/not a plan of this version/);
    expect(await snapshot(root)).toEqual(before);
  });

  test('an entry written after the plan, or replaced by another directory, is kept', async () => {
    const { base, root, old } = await cacheRoot();
    await mkdir(path.join(root, 'other-project'));
    await age(path.join(root, 'other-project'), 100);
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    await writeFile(
      path.join(old, 'prepare-cache/key-a/new-file'),
      'a check wrote this\n',
    );
    /* Moved aside rather than deleted, so the new directory cannot reuse its inode. */
    await rename(path.join(root, 'other-project'), path.join(base, 'moved-aside'));
    await mkdir(path.join(root, 'other-project'));
    await age(path.join(root, 'other-project'), 100);

    const receipt = await applyLocalCheckCacheRetention(plan, {
      root,
      processPaths: idle,
    });

    const outcome = (name: string) =>
      receipt.entries.find((entry) => entry.name === name);
    expect(outcome('old-project')).toMatchObject({
      outcome: 'refused',
      reason: 'changed-after-plan',
    });
    expect(outcome('other-project')).toMatchObject({
      outcome: 'refused',
      reason: 'identity-changed',
    });
    expect(await Bun.file(path.join(old, 'prepare-cache/key-a/new-file')).exists()).toBe(
      true,
    );
  });

  test('a use is compared to the nanosecond: an unchanged entry goes, one used within the same millisecond stays', async () => {
    const base = await temporary('local-check-cache-precision-');
    const root = path.join(base, 'local-check');
    /* A kernel time with a fraction of a millisecond, as a real file has; a double keeps ~200 ns. */
    const used = 1_790_000_000.1234567;
    for (const name of ['unchanged', 'touched']) {
      await mkdir(path.join(root, name), { recursive: true });
      await writeFile(path.join(root, name, 'entry'), 'x'.repeat(8192));
      await utimes(path.join(root, name, 'entry'), used, used);
      await utimes(path.join(root, name), used, used);
    }
    const usedNs = (await lstat(path.join(root, 'unchanged/entry'), { bigint: true }))
      .mtimeNs;
    expect(usedNs % 1_000_000n).not.toBe(0n);
    const now = () => Math.floor(used * 1000) + 100 * HOUR;

    const plan = await planLocalCheckCacheRetention({ root, now, processPaths: idle });
    expect(verdicts(plan)).toEqual({
      touched: ['expired', null],
      unchanged: ['expired', null],
    });
    const recorded = plan.entries.find((entry) => entry.name === 'unchanged')?.lastUsedAt;
    expect(recorded).toBe(
      `2026-09-21T14:13:20.${(usedNs % 1_000_000_000n).toString().padStart(9, '0')}Z`,
    );
    /* A write a microsecond later: the same millisecond, so only an exact comparison sees it. */
    await utimes(path.join(root, 'touched/entry'), used + 0.000_001, used + 0.000_001);
    const touchedNs = (await lstat(path.join(root, 'touched/entry'), { bigint: true }))
      .mtimeNs;
    expect(touchedNs).toBeGreaterThan(usedNs);
    expect(touchedNs / 1_000_000n).toBe(usedNs / 1_000_000n);

    const receipt = await applyLocalCheckCacheRetention(plan, {
      root,
      now,
      processPaths: idle,
    });

    expect(
      Object.fromEntries(
        receipt.entries.map((entry) => [entry.name, [entry.outcome, entry.reason]]),
      ),
    ).toEqual({
      touched: ['refused', 'changed-after-plan'],
      unchanged: ['removed', null],
    });
    expect(await Bun.file(path.join(root, 'touched/entry')).exists()).toBe(true);
  });

  test('a check holding the state root keeps it from a plan and from an apply', async () => {
    const { root, old } = await cacheRoot();
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    await holdLocalCheckState(old, async () => {
      const receipt = await applyLocalCheckCacheRetention(plan, {
        root,
        processPaths: idle,
      });
      expect(receipt.entries.find((entry) => entry.name === 'old-project')).toMatchObject(
        {
          outcome: 'refused',
          reason: 'occupied',
        },
      );
      /* The lock file now exists, so a plan can ask it whether a check holds it. */
      const busy = await planLocalCheckCacheRetention({ root, processPaths: idle });
      expect(verdicts(busy)['old-project']).toEqual(['refused', 'occupied']);
    });
    expect(await lstat(old)).toBeDefined();
  });

  test('a check that took the lock since the plan is a use, though it left no other trace', async () => {
    const { root, old } = await cacheRoot();
    await holdLocalCheckState(old, async () => {});
    await age(localCheckLockFile(old), 100);
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    expect(verdicts(plan)['old-project']).toEqual(['expired', null]);
    await holdLocalCheckState(old, async () => {});

    const receipt = await applyLocalCheckCacheRetention(plan, {
      root,
      processPaths: idle,
    });

    expect(receipt.entries.find((entry) => entry.name === 'old-project')).toMatchObject({
      outcome: 'refused',
      reason: 'changed-after-plan',
    });
  });

  test('an apply that removed nothing is not a use of the entry it looked at', async () => {
    const { root, old } = await cacheRoot();
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    const outcome = async (processPaths: () => Promise<never[] | null>) =>
      (await applyLocalCheckCacheRetention(plan, { root, processPaths })).entries.find(
        (entry) => entry.name === 'old-project',
      )?.outcome;

    expect(await outcome(async () => null)).toBe('refused');
    expect((await lstat(localCheckLockFile(old))).size).toBe(0);
    const again = await planLocalCheckCacheRetention({ root, processPaths: idle });
    expect(verdicts(again)['old-project']).toEqual(['expired', null]);
    expect(await outcome(idle)).toBe('removed');
  });

  test('a check that took the lock for the first time since the plan is a use', async () => {
    const { root, old } = await cacheRoot();
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    await holdLocalCheckState(old, async () => {});
    const receipt = await applyLocalCheckCacheRetention(plan, {
      root,
      processPaths: idle,
    });
    expect(receipt.entries.find((entry) => entry.name === 'old-project')).toMatchObject({
      outcome: 'refused',
      reason: 'changed-after-plan',
    });
  });

  test('a process inside the entry, or a host that cannot say, keeps it', async () => {
    const { root, old } = await cacheRoot();
    const inside = async () => [
      { paths: ['/', path.join(old, 'prepare-cache/key-a/node_modules/big')] },
    ];
    const unknown = async () => null;

    expect(
      verdicts(await planLocalCheckCacheRetention({ root, processPaths: inside }))[
        'old-project'
      ],
    ).toEqual(['refused', 'live']);
    expect(
      verdicts(await planLocalCheckCacheRetention({ root, processPaths: unknown }))[
        'old-project'
      ],
    ).toEqual(['refused', 'liveness-unmeasurable']);

    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    const receipt = await applyLocalCheckCacheRetention(plan, {
      root,
      processPaths: unknown,
    });
    expect(receipt.entries.find((entry) => entry.name === 'old-project')).toMatchObject({
      outcome: 'refused',
      reason: 'liveness-unmeasurable',
    });
    expect(await lstat(old)).toBeDefined();
  });

  test('a process of another account that names the entry in its command line keeps it', async () => {
    const { root, old } = await cacheRoot();
    const seen = async (command: string) =>
      verdicts(
        await planLocalCheckCacheRetention({
          root,
          processPaths: async () => [{ command }],
        }),
      )['old-project'];

    expect(await seen(`tar -cf - ${old}/prepare-cache --quiet`)).toEqual([
      'refused',
      'live',
    ]);
    expect(await seen(`tar -cf - ${path.dirname(root)}/elsewhere`)).toEqual([
      'expired',
      null,
    ]);
  });

  test('a root reached through a link is compared by the path the system names files with', async () => {
    const { base, root, old } = await cacheRoot();
    const link = path.join(base, 'linked');
    await symlink(root, link);
    const held = path.join(await realpath(old), 'prepare-cache');
    const plan = await planLocalCheckCacheRetention({
      root: `${link}/.`,
      processPaths: async () => [{ paths: [held] }],
    });
    expect(verdicts(plan)['old-project']).toEqual(['refused', 'live']);
  });

  testRequiring(missingFrom(needs.linux(), needs.root()))(
    'procfs sees a real process working inside the entry',
    async () => {
      const { root, old } = await cacheRoot();
      const child = spawnUnderTest(['cat'], {
        cwd: path.join(old, 'prepare-cache'),
        stdin: 'pipe',
        stdout: 'ignore',
      });
      try {
        const plan = await planLocalCheckCacheRetention({ root });
        expect(verdicts(plan)['old-project']).toEqual(['refused', 'live']);
      } finally {
        child.stdin.end();
        await child.exited;
      }
      const after = await planLocalCheckCacheRetention({ root });
      expect(verdicts(after)['old-project']).toEqual(['expired', null]);
    },
    30_000,
  );

  test('a missing root plans nothing and applies nothing', async () => {
    const base = await temporary('local-check-cache-absent-');
    const root = path.join(base, 'local-check');
    const plan = await planLocalCheckCacheRetention({ root, processPaths: idle });
    expect(plan.entries).toEqual([]);
    expect(
      (await applyLocalCheckCacheRetention(plan, { root, processPaths: idle })).entries,
    ).toEqual([]);
  });
});
