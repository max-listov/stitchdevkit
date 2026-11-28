import { describe, expect, test } from 'bun:test';
import type { RunDiskMeasurement } from '../src/run/admission-disk.ts';
import { acquireWorkloadFence, type FenceDeps } from '../src/run/workload/guard-fence.ts';
import {
  GUARD_UNIT,
  type GuardWorld,
  guardWorld,
  persistedEntry,
  seedAdmission,
  storedAdmissions,
} from './fixtures/guard-world.ts';

const OWN_CGROUP = `/system.slice/${GUARD_UNIT}`;
const FILESYSTEM = '2049';

/** A machine that agrees with the admission everywhere; a case changes the one thing it refuses on. */
function agreeing(world: GuardWorld, changes: Partial<FenceDeps> = {}): FenceDeps {
  return {
    platform: 'linux',
    ownCgroup: () => OWN_CGROUP,
    isHeld: async () => true,
    measureDisk: async (): Promise<RunDiskMeasurement> => ({
      root: world.scratchRoot,
      filesystem: FILESYSTEM,
      freeBytes: 10_000,
    }),
    measureCache: async (lease) => lease,
    ...changes,
  };
}

/** The refusal text, read whole: a throw of the wrong kind must fail the case that names this one. */
async function refusalOf(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error('test-fence-did-not-refuse');
}

async function leased(world: GuardWorld): Promise<void> {
  world.entry.disk = { root: world.scratchRoot, filesystem: FILESYSTEM, bytes: 4096 };
  world.entry.cache = {
    root: `${world.scratchRoot}/cache`,
    filesystem: FILESYSTEM,
    inode: '77',
    mode: 'writer',
  };
  world.manifest.installCacheRoot = world.entry.cache.root;
  await seedAdmission(world);
}

describe('the guard may start its payload only inside the fence its admission describes', () => {
  test('the operation budget must match its admission through the launch fence', async () => {
    const world = await guardWorld();
    const budget = { memoryMb: 256, cpuPercent: 50, scratchMb: world.manifest.scratchMb };
    world.entry.budget = budget;
    world.manifest.budget = { ...budget, memoryMb: 512 };
    await seedAdmission(world);
    expect(await refusalOf(acquireWorkloadFence(world.manifest, agreeing(world)))).toBe(
      'run-workload-launch-fenced: budget reservation differs',
    );
    expect((await persistedEntry(world)).workload?.phase).toBe('pending');
    world.manifest.budget = budget;
    const acquired = await acquireWorkloadFence(world.manifest, agreeing(world));
    expect(acquired.entry.budget).toEqual(budget);
    expect((await persistedEntry(world)).budget).toEqual(budget);
  });
  test('a matching admission is persisted as running with the measured cgroup', async () => {
    const world = await guardWorld();
    const fence = await acquireWorkloadFence(world.manifest, agreeing(world));
    expect(fence.scope).toMatchObject({ phase: 'running', cgroup: OWN_CGROUP });
    const stored = await persistedEntry(world);
    expect(stored.workload).toEqual({
      unit: GUARD_UNIT,
      manager: 'system',
      phase: 'running',
      cgroup: OWN_CGROUP,
    });
  });

  test('a leased disk and cache that still match are accepted', async () => {
    const world = await guardWorld({ diskReserveBytes: 5_000 });
    await leased(world);
    const fence = await acquireWorkloadFence(world.manifest, agreeing(world));
    expect(fence.scope.phase).toBe('running');
  });

  const refusals: {
    name: string;
    expected: string;
    prepare?: (world: GuardWorld) => Promise<void> | void;
    machine?: (world: GuardWorld) => Partial<FenceDeps>;
  }[] = [
    {
      name: 'no admission for the manifest',
      expected: 'run-workload-launch-fenced: admission is no longer pending',
      prepare: (world) => {
        world.entry = { ...world.entry, admissionId: crypto.randomUUID() };
      },
    },
    {
      name: 'an admission without a workload scope',
      expected: 'run-workload-launch-fenced: admission is no longer pending',
      prepare: (world) => {
        delete world.entry.workload;
      },
    },
    {
      name: 'an admission for another unit',
      expected: 'run-workload-launch-fenced: admission is no longer pending',
      prepare: (world) => {
        world.entry.workload = {
          unit: `devkit-workload-${crypto.randomUUID()}.scope`,
          manager: 'system',
          phase: 'pending',
        };
      },
    },
    {
      name: 'an admission that is already running',
      expected: 'run-workload-launch-fenced: admission is no longer pending',
      prepare: (world) => {
        world.entry.workload = {
          unit: GUARD_UNIT,
          manager: 'system',
          phase: 'running',
          cgroup: OWN_CGROUP,
        };
      },
    },
    {
      name: 'a platform without cgroups',
      expected: 'run-workload-launch-unbounded: guard is outside its declared scope',
      machine: () => ({ platform: 'darwin' }),
    },
    {
      name: 'a guard in the cgroup of another unit',
      expected: 'run-workload-launch-unbounded: guard is outside its declared scope',
      machine: () => ({
        ownCgroup: () => `/system.slice/devkit-workload-${crypto.randomUUID()}.scope`,
      }),
    },
    {
      name: 'a guard with no readable cgroup',
      expected: 'run-workload-launch-unbounded: guard is outside its declared scope',
      machine: () => ({ ownCgroup: () => null }),
    },
    {
      name: 'a supervisor that is gone',
      expected: 'run-workload-launch-fenced: supervisor lifetime ended',
      machine: () => ({ isHeld: async () => false }),
    },
    {
      name: 'a scratch root on another directory than the reservation',
      expected: 'run-workload-launch-fenced: reserved filesystem changed',
      prepare: leased,
      machine: (world) => ({
        measureDisk: async () => ({
          root: `${world.scratchRoot}-moved`,
          filesystem: FILESYSTEM,
          freeBytes: 10_000,
        }),
      }),
    },
    {
      name: 'a scratch root on another filesystem than the reservation',
      expected: 'run-workload-launch-fenced: reserved filesystem changed',
      prepare: leased,
      machine: (world) => ({
        measureDisk: async () => ({
          root: world.scratchRoot,
          filesystem: '9999',
          freeBytes: 10_000,
        }),
      }),
    },
    {
      name: 'free space already below the declared reserve',
      expected: 'run-workload-disk-reserve-exceeded: free=4000 B; reserve=5000 B',
      prepare: async (world) => {
        world.manifest.diskReserveBytes = 5_000;
        await leased(world);
      },
      machine: (world) => ({
        measureDisk: async () => ({
          root: world.scratchRoot,
          filesystem: FILESYSTEM,
          freeBytes: 4_000,
        }),
      }),
    },
    {
      name: 'an install cache that is not the leased one',
      expected: 'run-workload-launch-fenced: cache lease differs',
      prepare: async (world) => {
        await leased(world);
        world.manifest.installCacheRoot = `${world.scratchRoot}/other-cache`;
      },
    },
    {
      name: 'a leased cache on another filesystem',
      expected: 'run-workload-launch-fenced: cache identity changed',
      prepare: leased,
      machine: () => ({ measureCache: async (lease) => ({ ...lease, filesystem: '1' }) }),
    },
    {
      name: 'a leased cache directory replaced by another inode',
      expected: 'run-workload-launch-fenced: cache identity changed',
      prepare: leased,
      machine: () => ({ measureCache: async (lease) => ({ ...lease, inode: '78' }) }),
    },
  ];

  for (const refusal of refusals) {
    test(`refuses ${refusal.name} and leaves the registry as the supervisor wrote it`, async () => {
      const world = await guardWorld();
      await refusal.prepare?.(world);
      await seedAdmission(world);
      const before = await storedAdmissions(world);
      const message = await refusalOf(
        acquireWorkloadFence(
          world.manifest,
          agreeing(world, refusal.machine?.(world) ?? {}),
        ),
      );
      expect(message).toBe(refusal.expected);
      expect(await storedAdmissions(world)).toEqual(before);
    });
  }
});
