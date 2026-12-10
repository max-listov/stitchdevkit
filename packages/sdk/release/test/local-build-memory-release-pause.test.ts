import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  localBuildResourceCheck,
  runLocalBuildResourceCheck,
} from '../src/build/build-resource-context.ts';
import {
  LocalBuildMemoryRefusedError,
  type LocalMemoryMeasurement,
} from '../src/build/local-build-memory.ts';
import { createLocalReleaseMemoryReclaimer } from '../src/build/local-memory-pause.ts';
import type { SystemdStandControl } from '../src/node/memory/systemd-stand-control.ts';
import type { ReleaseMemory } from '../src/node/policy/release-memory-contract.ts';

const GIB = 1024 * 1024 * 1024;

function measured(bytes: number): LocalMemoryMeasurement {
  return {
    availableMemoryBytes: bytes,
    hostAvailableMemoryBytes: bytes,
    cgroup: { status: 'not-applicable' },
  };
}

function fakeSystemd(
  initialOnline: readonly string[],
  stoppedLog: string[],
  startedLog: string[],
): {
  control: SystemdStandControl;
  online: Set<string>;
} {
  const online = new Set(initialOnline);
  const all = [...new Set(initialOnline)];
  return {
    online,
    control: {
      async online(units) {
        return units.filter((unit) => online.has(unit));
      },
      async stop(units) {
        for (const unit of units) {
          online.delete(unit);
          stoppedLog.push(unit);
        }
      },
      async start(units) {
        for (const unit of units) {
          online.add(unit);
          startedLog.push(unit);
        }
      },
      async fallen() {
        return [];
      },
      async held(units) {
        return units === undefined
          ? [...all]
          : units.filter((unit) => all.includes(unit));
      },
      async sliceServices() {
        return [...all];
      },
    },
  };
}

const POLICY: ReleaseMemory = {
  schema: 'release-memory/v1',
  pauseSystemd: [
    {
      unit: 'dev-frontend.service',
      reason: 'Next dev server holds 3 GiB needed by release gates',
    },
    {
      unit: 'dev-backend.service',
      reason: 'Dev API holds 1 GiB needed by release gates',
    },
  ],
  systemdSlice: 'dev-stands.slice',
};

const tempRoot = temporaryRoots();

describe('local deploy gates pause release-memory stands before refusing headroom', () => {
  test('pauses declared stands when headroom is short, admits the gate, and restores stands on completion and error', async () => {
    const temp = await tempRoot('devkit-local-mem-pause-');
    const recordsDirectory = path.join(temp, 'pauses');
    await mkdir(recordsDirectory, { recursive: true });
    const stopped: string[] = [];
    const started: string[] = [];
    const reports: string[] = [];
    const systemd = fakeSystemd(
      ['dev-frontend.service', 'dev-backend.service'],
      stopped,
      started,
    );

    // Available RAM grows by 3 GiB when dev-frontend.service stops and by 1 GiB when dev-backend.service stops.
    const measure = async () => {
      let avail = 5 * GIB;
      if (!systemd.online.has('dev-frontend.service')) avail += 3 * GIB;
      if (!systemd.online.has('dev-backend.service')) avail += 1 * GIB;
      return measured(avail);
    };

    const reclaimer = createLocalReleaseMemoryReclaimer({
      report: (line) => reports.push(line),
      runContext: {
        admissionId: null,
        label: 'sample-deploy-source-gates',
        project: 'sample',
        kind: 'release',
      },
      deps: {
        policyDirectory: temp,
        recordsDirectory,
        readMemory: () => POLICY,
        systemd: systemd.control,
        drift: async () => null,
        measure,
      },
    });

    let executed = false;
    try {
      await runLocalBuildResourceCheck(
        async () => {
          // Command requires 7 GiB; initial available is 5 GiB -> pauses dev-frontend.service (8 GiB >= 7 GiB) and admits!
          const admission = localBuildResourceCheck.getStore();
          if (!admission) throw new Error('expected active localBuildResourceCheck');
          await admission.run(
            {
              command: 'bun',
              args: ['run', 'test:heavy'],
              cwd: temp,
              output: 'operator',
              descendants: 'terminate-after-leader',
              timeoutMs: 60_000,
              buildResourceLimits: { memoryMb: 7 * 1024 },
            },
            async () => {
              expect(systemd.online.has('dev-frontend.service')).toBe(false);
              // Incremental mode: stopped once 8 GiB >= 7 GiB, did not stop dev-backend.service unnecessarily.
              expect(systemd.online.has('dev-backend.service')).toBe(true);
              executed = true;
            },
          );
        },
        {
          nodeRunPlace: null,
          measure,
          report: () => {},
          reclaimMemory: reclaimer.reclaim,
        },
      );
    } finally {
      await reclaimer.restore();
    }

    expect(executed).toBe(true);
    expect(stopped).toEqual(['dev-frontend.service']);
    expect(started).toEqual(['dev-frontend.service']);
    expect(systemd.online.has('dev-frontend.service')).toBe(true);
    expect(reports.some((line) => line.includes('paused dev-frontend.service'))).toBe(
      true,
    );
  });

  test('negative control: refuses with headroom-insufficient when no release-memory stand can free enough memory, restoring any paused stand', async () => {
    const temp = await tempRoot('devkit-local-mem-refuse-');
    const recordsDirectory = path.join(temp, 'pauses');
    await mkdir(recordsDirectory, { recursive: true });
    const stopped: string[] = [];
    const started: string[] = [];
    const systemd = fakeSystemd(['dev-frontend.service'], stopped, started);

    // Even after pausing dev-frontend.service (+1 GiB -> 5 GiB total), the command still requires 7 GiB.
    const measure = async () =>
      measured(systemd.online.has('dev-frontend.service') ? 4 * GIB : 5 * GIB);

    const reclaimer = createLocalReleaseMemoryReclaimer({
      report: () => {},
      deps: {
        policyDirectory: temp,
        recordsDirectory,
        readMemory: () => POLICY,
        systemd: systemd.control,
        drift: async () => null,
        measure,
      },
    });

    let caught: unknown;
    try {
      await runLocalBuildResourceCheck(
        async () => {
          const admission = localBuildResourceCheck.getStore();
          if (!admission) throw new Error('expected active localBuildResourceCheck');
          await admission.run(
            {
              command: 'bun',
              args: ['run', 'test:heavy'],
              cwd: temp,
              output: 'operator',
              descendants: 'terminate-after-leader',
              timeoutMs: 60_000,
              buildResourceLimits: { memoryMb: 7 * 1024 },
            },
            async () => {},
          );
        },
        {
          nodeRunPlace: null,
          measure,
          report: () => {},
          reclaimMemory: reclaimer.reclaim,
        },
      );
    } catch (error) {
      caught = error;
    } finally {
      await reclaimer.restore();
    }

    if (!(caught instanceof LocalBuildMemoryRefusedError)) {
      throw new Error(`expected LocalBuildMemoryRefusedError, got ${String(caught)}`);
    }
    expect(caught.detail.reason).toBe('headroom-insufficient');
    expect(stopped).toEqual(['dev-frontend.service']);
    // Paused stand was immediately restored when pausing did not free enough memory.
    expect(started).toEqual(['dev-frontend.service']);
    expect(systemd.online.has('dev-frontend.service')).toBe(true);
  });

  test('negative control: refuses with headroom-insufficient when no release-memory.json exists', async () => {
    const temp = await tempRoot('devkit-local-mem-nopolicy-');
    const measure = async () => measured(4 * GIB);
    const reclaimer = createLocalReleaseMemoryReclaimer({
      report: () => {},
      deps: {
        policyDirectory: temp,
        recordsDirectory: path.join(temp, 'pauses'),
        readMemory: () => null,
        measure,
      },
    });

    let caught: unknown;
    try {
      await runLocalBuildResourceCheck(
        async () => {
          const admission = localBuildResourceCheck.getStore();
          if (!admission) throw new Error('expected active localBuildResourceCheck');
          await admission.run(
            {
              command: 'bun',
              args: ['run', 'test:heavy'],
              cwd: temp,
              output: 'operator',
              descendants: 'terminate-after-leader',
              timeoutMs: 60_000,
              buildResourceLimits: { memoryMb: 7 * 1024 },
            },
            async () => {},
          );
        },
        {
          nodeRunPlace: null,
          measure,
          report: () => {},
          reclaimMemory: reclaimer.reclaim,
        },
      );
    } catch (error) {
      caught = error;
    } finally {
      await reclaimer.restore();
    }

    if (!(caught instanceof LocalBuildMemoryRefusedError)) {
      throw new Error(`expected LocalBuildMemoryRefusedError, got ${String(caught)}`);
    }
    expect(caught.detail.reason).toBe('headroom-insufficient');
  });
});
