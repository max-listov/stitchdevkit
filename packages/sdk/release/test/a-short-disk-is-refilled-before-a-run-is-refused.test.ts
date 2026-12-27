import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import type { HostAppsSystemdObservation } from '../src/host-apps/driver-contract.ts';
import type { DevStandNextCacheProbes } from '../src/node/dev-stands/next-cache-retention.ts';
import { pinDevStand } from '../src/node/dev-stands/policy-store.ts';
import {
  enforceBuildDirectoryQuotas,
  PROJECT_BUILD_DIRECTORIES_FILE,
  projectBuildDirectoriesOf,
} from '../src/node/disk-guard.ts';
import { reclaimNodeDisk } from '../src/node/disk-reclaim.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;
const HOUR = 3_600_000;

function observed(unit: string, running: boolean): HostAppsSystemdObservation {
  return {
    unit,
    loadState: 'loaded',
    activeState: running ? 'active' : 'inactive',
    subState: running ? 'running' : 'dead',
    result: 'success',
    pid: running ? 1 : null,
    restarts: 0,
    activeEnterTimestampMonotonic: null,
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    cpuQuotaPercent: null,
    tasksCurrent: running ? 1 : 0,
  };
}

/** A node whose stands each hold one `.next/dev` cache written `writtenHoursAgo` hours ago and read just now. */
async function nodeWithStands(
  stands: Record<string, { running: boolean; writtenHoursAgo: number }>,
) {
  const base = await tempRoot('short-disk-');
  const stateRoot = path.join(base, 'state');
  const policyDirectory = path.join(base, 'etc');
  const systemdUnitDir = path.join(base, 'units');
  const profileFile = path.join(policyDirectory, 'profile.json');
  for (const directory of [stateRoot, policyDirectory, systemdUnitDir])
    await mkdir(directory, { recursive: true });
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      nodeId: 'test-dev',
      environment: 'development',
      mode: 'systemd',
      stateRoot,
    }),
  );
  await writeNodeSettings(policyDirectory, { 'free-disk': 5 });
  const observedUnits = new Map<string, HostAppsSystemdObservation>();
  const caches: Record<string, string> = {};
  for (const [id, stand] of Object.entries(stands)) {
    const root = path.join(base, id);
    const cache = path.join(root, '.next/dev');
    await mkdir(cache, { recursive: true });
    await writeFile(path.join(cache, 'chunk.bin'), 'x'.repeat(8192));
    const written = new Date(Date.now() - stand.writtenHoursAgo * HOUR);
    await utimes(path.join(cache, 'chunk.bin'), new Date(), written);
    await utimes(cache, new Date(), written);
    caches[id] = path.join(root, '.next');
    const unit = `${id}-web.service`;
    await writeFile(
      path.join(systemdUnitDir, unit),
      ownedByStand(
        [
          '[Unit]',
          `Description=${id} web`,
          '[Service]',
          `WorkingDirectory=${root}`,
          'ExecStart=/usr/local/bin/bun run dev',
        ],
        id,
        'web',
        root,
      ).contents,
    );
    observedUnits.set(unit, observed(unit, stand.running));
  }
  const probes: DevStandNextCacheProbes = {
    profileFile,
    systemdUnitDir,
    roleOptions: { observedUnits },
    processPaths: async () => [],
    pausedUnits: async () => new Set(),
  };
  const lines: string[] = [];
  const reclaim = (freeGb: () => number) =>
    reclaimNodeDisk(
      {
        policyDirectory,
        stateRoot,
        directories: [base],
        busy: async () => false,
        report: (line) => lines.push(line),
      },
      { freeBytes: async () => freeGb() * GIB, stands: probes },
    );
  const left = async (id: string) => (await readdir(caches[id] ?? '')).length > 0;
  return { base, stateRoot, policyDirectory, profileFile, lines, reclaim, left };
}

/*
 * A disk filled to 95 % three times on one node while the caches of stopped stands sat on it: the
 * walk over the stands never touched them, and a search that read the files made them look used.
 */
test('the walk removes the day-old cache of a stopped stand that was only read since, and leaves a running, a pinned and a fresh one', async () => {
  const node = await nodeWithStands({
    stopped: { running: false, writtenHoursAgo: 30 },
    running: { running: true, writtenHoursAgo: 30 },
    pinned: { running: false, writtenHoursAgo: 30 },
    recent: { running: false, writtenHoursAgo: 3 },
  });
  await pinDevStand({
    standId: 'pinned',
    until: new Date(Date.now() + HOUR).toISOString(),
    reason: 'shown to a customer',
    setBy: 'operator',
    profileFile: node.profileFile,
    systemdUnitDir: path.join(node.base, 'units'),
  });

  const roomy = await node.reclaim(() => 100);
  expect(roomy.problems).toEqual([]);
  expect(roomy.removedCacheBytes).toBeGreaterThan(0);
  expect(await node.left('stopped')).toBe(false);
  expect(await node.left('running')).toBe(true);
  expect(await node.left('pinned')).toBe(true);
  expect(await node.left('recent')).toBe(true);
  expect(node.lines).toEqual([
    '→ disk: removed .next/dev of the stopped stand stopped, 0.0 GiB',
  ]);

  /* Under three thresholds the day is not waited out; the running and the pinned stand still stay. */
  await node.reclaim(() => 14);
  expect(await node.left('recent')).toBe(false);
  expect(await node.left('running')).toBe(true);
  expect(await node.left('pinned')).toBe(true);
});

test('a cache written minutes ago stays even on a short disk', async () => {
  const node = await nodeWithStands({
    justNow: { running: false, writtenHoursAgo: 0.1 },
  });
  expect((await node.reclaim(() => 1)).removedCacheBytes).toBe(0);
  expect(await node.left('justNow')).toBe(true);
});

test('under the refusal itself declared build directories lose their oldest entries, within their quota too, and nothing undeclared goes', async () => {
  const node = await nodeWithStands({});
  const root = path.join(node.base, 'app-alpha');
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, PROJECT_BUILD_DIRECTORIES_FILE),
    JSON.stringify({
      schema: 'devkit-build-directories/v1',
      directories: [{ path: 'build' }],
    }),
  );
  for (const [index, name] of ['oldest', 'middle', 'newest'].entries())
    for (const parent of ['build', 'data']) {
      const file = path.join(root, parent, name, 'object');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, name.repeat(4096));
      const written = new Date(Date.UTC(2026, 0, 1 + index));
      await utimes(file, written, written);
      await utimes(path.dirname(file), written, written);
    }
  const found = await projectBuildDirectoriesOf(root);
  if (!found) throw new Error('the declaration was not found');
  await enforceBuildDirectoryQuotas({
    stateRoot: node.stateRoot,
    policyDirectory: node.policyDirectory,
    project: 'app-alpha',
    root,
    declared: found.declared,
    busy: async () => false,
    report: () => {},
  });
  const built = async () => (await readdir(path.join(root, 'build'))).sort();

  /* Short, but a run would still be admitted: builds keep their directories. */
  await node.reclaim(() => 6);
  expect(await built()).toEqual(['middle', 'newest', 'oldest']);
  /* The disk lacks a few KiB to its two thresholds: one entry covers it. */
  let asked = 0;
  await node.reclaim(() => {
    asked += 1;
    return asked <= 2 ? 4 : 10 - 8192 / GIB;
  });
  expect(await built()).toEqual(['middle', 'newest']);
  expect(await readdir(path.join(root, 'data'))).toHaveLength(3);
  expect(await readFile(path.join(root, 'data/oldest/object'), 'utf8')).toStartWith(
    'oldest',
  );
  expect(node.lines.join('\n')).toContain('removed its 1 oldest entry (oldest)');
});

test('a cleanup that cannot look at the stands says so and does not throw', async () => {
  const node = await nodeWithStands({});
  await writeFile(node.profileFile, '{');
  const outcome = await node.reclaim(() => 1);
  expect(outcome.problems).toHaveLength(1);
  expect(node.lines[0]).toStartWith(
    '→ disk: the caches of stopped stands were not cleaned: ',
  );
});

test('a run about to be refused asks the node to free its disk and starts when that was enough', async () => {
  const order: string[] = [];
  const run = (gained: number) => {
    let free = 3;
    return withNodeRunPlace({
      label: 'suite',
      report: () => {},
      reclaim: async () => {
        order.push('own scratch');
        return null;
      },
      inside: async () => 'inside',
      unmanaged: async () => 'unmanaged',
      granted: async () => 'granted',
      deps: {
        held: () => null,
        interrupts: { on: () => {}, off: () => {} },
        disk: {
          refusal: async () => (free >= 5 ? null : `refused at ${free}`),
          reclaim: async () => {
            order.push('node');
            free += gained;
          },
          afterRun: async () => {},
        },
        take: async () => ({
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          release: async () => {},
        }),
      },
    });
  };
  expect(await run(4)).toEqual({ status: 'done', value: 'granted' });
  expect(await run(1)).toEqual({ status: 'refused', message: 'refused at 4' });
  expect(order).toEqual(['own scratch', 'node', 'own scratch', 'node']);
});
