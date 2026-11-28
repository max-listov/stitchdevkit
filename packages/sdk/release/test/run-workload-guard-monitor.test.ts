import { describe, expect, test } from 'bun:test';
import type { RunDiskMeasurement } from '../src/run/admission-disk.ts';
import type { AcquiredFence } from '../src/run/workload/guard-fence.ts';
import {
  type MonitorDeps,
  startWorkloadMonitor,
  type WorkloadMonitor,
} from '../src/run/workload/guard-monitor.ts';
import type { RunWorkloadScope } from '../src/run/workload/scope.ts';
import {
  GUARD_UNIT,
  type GuardWorld,
  guardWorld,
  persistedEntry,
  seedAdmission,
} from './fixtures/guard-world.ts';

const ONE_MIB = 1024 * 1024;

/** A world whose registry says the guard already runs, as it does after the fence. */
async function runningWorld(
  overrides: Parameters<typeof guardWorld>[0] = {},
): Promise<{ world: GuardWorld; acquired: AcquiredFence }> {
  const world = await guardWorld(overrides);
  world.entry.workload = {
    unit: GUARD_UNIT,
    manager: 'system',
    phase: 'running',
    cgroup: `/system.slice/${GUARD_UNIT}`,
  };
  await seedAdmission(world);
  return { world, acquired: { entry: world.entry, scope: world.entry.workload } };
}

interface Machine {
  deps: MonitorDeps;
  closed: RunWorkloadScope[];
  sleeps: number;
  diskReads: number;
}

/** A machine where the supervisor lives, the disk is roomy and sleeping costs nothing. */
function machine(changes: Partial<MonitorDeps> = {}, onSleep?: () => void): Machine {
  const state: Machine = {
    closed: [],
    sleeps: 0,
    diskReads: 0,
    deps: {
      isHeld: async () => true,
      closeScope: async (scope) => {
        state.closed.push(scope);
      },
      measureDisk: async (): Promise<RunDiskMeasurement> => {
        state.diskReads += 1;
        return { root: '/', filesystem: '1', freeBytes: 1_000_000 };
      },
      sleep: async () => {
        state.sleeps += 1;
        onSleep?.();
      },
      ...changes,
    },
  };
  return state;
}

async function abortReason(controller: AbortController): Promise<string> {
  const reason: unknown = controller.signal.reason;
  if (reason instanceof Error) return reason.message;
  throw new Error('test-monitor-did-not-abort');
}

describe('the monitor stops the payload for the reason that is true', () => {
  test('a vanished supervisor aborts the payload, persists closing and empties the scope once', async () => {
    const { world, acquired } = await runningWorld();
    const sim = machine({ isHeld: async () => false });
    const controller = new AbortController();
    const monitor = startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller,
      measureScratch: async () => 0,
      deps: sim.deps,
    });
    await monitor.settled;
    expect(await abortReason(controller)).toBe('run-workload-supervisor-ended');
    expect((await persistedEntry(world)).workload?.phase).toBe('closing');
    expect(sim.closed).toEqual([acquired.scope]);
    expect(sim.sleeps).toBe(0);
  });

  test('an admission that left running ends supervision even while the supervisor lives', async () => {
    const { world, acquired } = await runningWorld();
    world.entry.workload = {
      unit: GUARD_UNIT,
      manager: 'system',
      phase: 'closing',
      cgroup: acquired.scope.cgroup,
    };
    await seedAdmission(world);
    const sim = machine();
    const controller = new AbortController();
    await startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller,
      measureScratch: async () => 0,
      deps: sim.deps,
    }).settled;
    expect(await abortReason(controller)).toBe('run-workload-supervisor-ended');
    expect(sim.closed).toHaveLength(1);
  });

  test('a scratch tree over its budget aborts with the scratch refusal and leaves the scope to the payload outcome', async () => {
    const { world, acquired } = await runningWorld();
    const sim = machine();
    const controller = new AbortController();
    await startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller,
      measureScratch: async () => ONE_MIB + 1,
      deps: sim.deps,
    }).settled;
    expect(await abortReason(controller)).toBe('run-workload-scratch-exceeded');
    expect(sim.closed).toEqual([]);
    expect((await persistedEntry(world)).workload?.phase).toBe('running');
  });

  test('a scratch tree exactly at its budget is allowed to continue', async () => {
    const { world, acquired } = await runningWorld();
    let monitor: WorkloadMonitor | undefined;
    const sim = machine({}, () => monitor?.stop());
    const controller = new AbortController();
    monitor = startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller,
      measureScratch: async () => ONE_MIB,
      deps: sim.deps,
    });
    await monitor.settled;
    expect(controller.signal.aborted).toBe(false);
  });

  test('free space below the declared reserve aborts with the measured numbers', async () => {
    const { world, acquired } = await runningWorld({ diskReserveBytes: 5_000 });
    const sim = machine({
      measureDisk: async () => ({ root: '/', filesystem: '1', freeBytes: 4_000 }),
    });
    const controller = new AbortController();
    await startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller,
      measureScratch: async () => 0,
      deps: sim.deps,
    }).settled;
    expect(await abortReason(controller)).toBe(
      'run-workload-disk-reserve-exceeded: free=4000 B; reserve=5000 B',
    );
  });

  test('the disk is not measured when the manifest declares no reserve', async () => {
    const { world, acquired } = await runningWorld();
    let monitor: WorkloadMonitor | undefined;
    const sim = machine({}, () => monitor?.stop());
    monitor = startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller: new AbortController(),
      measureScratch: async () => 0,
      deps: sim.deps,
    });
    await monitor.settled;
    expect(sim.diskReads).toBe(0);
  });

  test('stop ends the loop: the sleep count stops growing', async () => {
    const { world, acquired } = await runningWorld();
    let monitor: WorkloadMonitor | undefined;
    const sim = machine({}, () => {
      if (sim.sleeps === 3) monitor?.stop();
    });
    monitor = startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller: new AbortController(),
      measureScratch: async () => 0,
      deps: sim.deps,
    });
    await monitor.settled;
    expect(sim.sleeps).toBe(3);
  });

  test('a payload that ends during a pass is not followed by another sleep', async () => {
    const { world, acquired } = await runningWorld();
    let monitor: WorkloadMonitor | undefined;
    const sim = machine();
    monitor = startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller: new AbortController(),
      measureScratch: async () => {
        monitor?.stop();
        return 0;
      },
      deps: sim.deps,
    });
    await monitor.settled;
    expect(sim.sleeps).toBe(0);
  });

  test('a failure of the loop itself aborts the payload and stays on the settled promise', async () => {
    const { world, acquired } = await runningWorld();
    const sim = machine();
    const controller = new AbortController();
    const monitor = startWorkloadMonitor({
      manifest: world.manifest,
      acquired,
      controller,
      measureScratch: async () => {
        throw new Error('run-scratch-measurement-unavailable');
      },
      deps: sim.deps,
    });
    await expect(monitor.settled).rejects.toThrow('run-scratch-measurement-unavailable');
    expect(await abortReason(controller)).toBe('run-scratch-measurement-unavailable');
  });
});
