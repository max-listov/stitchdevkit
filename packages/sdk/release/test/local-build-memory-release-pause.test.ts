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
import type { Pm2Control } from '../src/node/memory/stand-pause.ts';
import type { ReleaseMemory } from '../src/node/policy/release-memory-contract.ts';

const GIB = 1024 * 1024 * 1024;

function measured(bytes: number): LocalMemoryMeasurement {
  return {
    availableMemoryBytes: bytes,
    hostAvailableMemoryBytes: bytes,
    cgroup: { status: 'not-applicable' },
  };
}

function fakePm2(
  initialOnline: readonly string[],
  stoppedLog: string[],
  startedLog: string[],
): {
  control: Pm2Control;
  online: Set<string>;
} {
  const online = new Set(initialOnline);
  return {
    online,
    control: {
      async online(names) {
        return names.filter((name) => online.has(name));
      },
      async stop(names) {
        for (const name of names) {
          online.delete(name);
          stoppedLog.push(name);
        }
      },
      async start(names) {
        for (const name of names) {
          online.add(name);
          startedLog.push(name);
        }
      },
      async fallen() {
        return [];
      },
      async held() {
        return [...new Set([...initialOnline, ...online])];
      },
    },
  };
}

const POLICY: ReleaseMemory = {
  schema: 'release-memory/v1',
  pausePm2: [
    {
      name: 'dev-frontend',
      reason: 'Next dev server holds 3 GiB needed by release gates',
    },
    { name: 'dev-backend', reason: 'Dev API holds 1 GiB needed by release gates' },
  ],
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
    const pm2 = fakePm2(['dev-frontend', 'dev-backend'], stopped, started);

    // Available RAM grows by 3 GiB when dev-frontend stops and by 1 GiB when dev-backend stops.
    const measure = async () => {
      let avail = 5 * GIB;
      if (!pm2.online.has('dev-frontend')) avail += 3 * GIB;
      if (!pm2.online.has('dev-backend')) avail += 1 * GIB;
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
        pm2: pm2.control,
        drift: async () => null,
        measure,
      },
    });

    let executed = false;
    try {
      await runLocalBuildResourceCheck(
        async () => {
          // Command requires 7 GiB; initial available is 5 GiB -> pauses dev-frontend (8 GiB >= 7 GiB) and admits!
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
              expect(pm2.online.has('dev-frontend')).toBe(false);
              // Incremental mode: stopped once 8 GiB >= 7 GiB, did not stop dev-backend unnecessarily.
              expect(pm2.online.has('dev-backend')).toBe(true);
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
    expect(stopped).toEqual(['dev-frontend']);
    expect(started).toEqual(['dev-frontend']);
    expect(pm2.online.has('dev-frontend')).toBe(true);
    expect(reports.some((line) => line.includes('paused dev-frontend'))).toBe(true);
  });

  test('negative control: refuses with headroom-insufficient when no release-memory stand can free enough memory, restoring any paused stand', async () => {
    const temp = await tempRoot('devkit-local-mem-refuse-');
    const recordsDirectory = path.join(temp, 'pauses');
    await mkdir(recordsDirectory, { recursive: true });
    const stopped: string[] = [];
    const started: string[] = [];
    const pm2 = fakePm2(['dev-frontend'], stopped, started);

    // Even after pausing dev-frontend (+1 GiB -> 5 GiB total), the command still requires 7 GiB.
    const measure = async () =>
      measured(pm2.online.has('dev-frontend') ? 4 * GIB : 5 * GIB);

    const reclaimer = createLocalReleaseMemoryReclaimer({
      report: () => {},
      deps: {
        policyDirectory: temp,
        recordsDirectory,
        readMemory: () => POLICY,
        pm2: pm2.control,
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
    expect(stopped).toEqual(['dev-frontend']);
    // Paused stand was immediately restored when pausing did not free enough memory.
    expect(started).toEqual(['dev-frontend']);
    expect(pm2.online.has('dev-frontend')).toBe(true);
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
