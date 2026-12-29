import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AVAILABLE_RUN_MANAGER,
  MISSING_RUN_MANAGER,
} from '../../../../test/fixtures/available-run-manager.ts';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { TerminalCommandSignal } from '../../src/terminal-command.ts';
import type { HeldNodeRun } from '../src/node/held-run.ts';
import { readPauseHistory } from '../src/node/memory/pause-history.ts';
import { PAUSE_CONTEXT_DIRECTORY } from '../src/node/memory/pause-records.ts';
import { admitRunPlaceHeadroom } from '../src/node/memory/run-headroom.ts';
import {
  prepareHeadroomStands,
  STAND_WARMUP_MS,
} from '../src/node/memory/stand-headroom.ts';
import {
  pauseStandsForRun,
  RELEASE_MEMORY_PAUSES,
  readReleaseMemory,
  recoverReleaseMemoryPause,
} from '../src/node/memory/stand-pause.ts';
import type { SystemdStandControl } from '../src/node/memory/systemd-stand-control.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const managedTest = testRequiring(MISSING_RUN_MANAGER);
const GIB = 1_024 ** 3;
const BUDGET = { memoryMb: 8_192, scratchMb: 1_024 };
const HELD: HeldNodeRun = {
  unit: 'devkit-run-0123456789ab.scope',
  manager: 'system',
  scratchBytes: 1_024 * 1_024 * 1_024,
  cpuPercent: 400,
};

function fakeSystemd(input: { online: string[]; held?: string[] }): {
  systemd: SystemdStandControl;
  calls: string[];
  currentOnline: () => string[];
} {
  const online = new Set(input.online);
  const held = input.held ?? [...input.online];
  const calls: string[] = [];
  return {
    calls,
    currentOnline: () => [...online].sort(),
    systemd: {
      online: async (units) => units.filter((unit) => online.has(unit)),
      fallen: async () => [],
      held: async (units) =>
        units === undefined ? [...held] : units.filter((unit) => held.includes(unit)),
      stop: async (units) => {
        calls.push(`stop:${units.join(',')}`);
        for (const unit of units) online.delete(unit);
      },
      start: async (units) => {
        calls.push(`start:${units.join(',')}`);
        for (const unit of units) online.add(unit);
      },
      sliceServices: async () => [...held],
    },
  };
}

async function writePolicy(policyDir: string) {
  await writeNodeSettings(policyDir, {
    'pause-stands': {
      'dev-frontend.service': 'dev server holds 3 GiB',
      'dev-backend.service': 'dev API holds 1 GiB',
    },
    'keep-stands': { 'dev-worker.service': 'slow stop timeout' },
    'stand-slice': 'dev-stands.slice',
  });
}

function writtenPolicy(policyDir: string) {
  const memory = readReleaseMemory(policyDir);
  if (memory === null) throw new Error('the node of the test names no stands');
  return memory;
}

describe('a heavy run short of memory from stands pauses them like a release', () => {
  test('pauses online pauseSystemd stands, records the pause for observers, re-measures, and restores on success', async () => {
    const root = await tempRoot('run-stand-pause-ok-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    const fake = fakeSystemd({
      online: ['dev-frontend.service', 'dev-worker.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });
    const lines: string[] = [];
    let measures = 0;

    const admissionId = '33333333-3333-4333-8333-333333333333';
    const outcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: (line) => lines.push(line),
      measure: async () => {
        measures += 1;
        return {
          availableMemoryBytes: fake.currentOnline().includes('dev-frontend.service')
            ? 5 * GIB
            : 10 * GIB,
          freeDiskBytes: 20 * GIB,
        };
      },
      runContext: {
        admissionId,
        label: 'project-gate',
        project: 'demo-project',
        kind: 'gate',
      },
      deps: { systemd: fake.systemd },
    });

    expect(outcome.status).toBe('admitted');
    expect(measures).toBe(2);
    expect(fake.calls).toEqual(['stop:dev-frontend.service']);
    expect(fake.currentOnline()).toEqual(['dev-worker.service']);

    /* Calling with only `recordsDirectory` stays isolated from host `/etc/stitchdevkit` and `/var/lib/stitchdevkit`. */
    const isolatedSnapshot = await readNodeMemoryPauses({ recordsDirectory });
    expect(isolatedSnapshot.status).toBe('ok');
    if (isolatedSnapshot.status === 'ok') {
      expect(isolatedSnapshot.configuredStands).toEqual([]);
      expect(isolatedSnapshot.pauses).toHaveLength(1);
      expect(isolatedSnapshot.pauses[0]).toMatchObject({
        pid: process.pid,
        stands: ['dev-frontend.service'],
        returnedAt: null,
        state: 'active',
        admissionId,
        label: 'project-gate',
        project: 'demo-project',
        kind: 'gate',
        reasons: { 'dev-frontend.service': 'dev server holds 3 GiB' },
        expectedDurationMs: null,
        expectedReturnAt: null,
      });
    }

    const activeSnapshot = await readNodeMemoryPauses({
      recordsDirectory,
      policyDirectory: root,
    });
    expect(activeSnapshot.status).toBe('ok');
    if (activeSnapshot.status === 'ok') {
      expect(activeSnapshot.configuredStands).toEqual([
        { name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' },
        { name: 'dev-backend.service', reason: 'dev API holds 1 GiB' },
      ]);
      expect(activeSnapshot.pauses).toHaveLength(1);
      expect(activeSnapshot.pauses[0]).toMatchObject({
        pid: process.pid,
        stands: ['dev-frontend.service'],
        returnedAt: null,
        state: 'active',
        admissionId,
        label: 'project-gate',
        project: 'demo-project',
        kind: 'gate',
        reasons: { 'dev-frontend.service': 'dev server holds 3 GiB' },
      });
    }

    if (outcome.status === 'admitted') await outcome.restore();
    expect(fake.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);
    expect(fake.currentOnline()).toEqual(['dev-frontend.service', 'dev-worker.service']);

    const returnedSnapshot = await readNodeMemoryPauses({
      recordsDirectory,
      policyDirectory: root,
    });
    expect(returnedSnapshot.status).toBe('ok');
    if (returnedSnapshot.status === 'ok') {
      expect(returnedSnapshot.pauses[0]?.state).toBe('returned');
      expect(returnedSnapshot.pauses[0]?.returnedAt).toBeString();
      expect(returnedSnapshot.pauses[0]?.expectedDurationMs).toBeNull();
      expect(returnedSnapshot.pauses[0]?.expectedReturnAt).toBeNull();
      expect(returnedSnapshot.history).toMatchObject([
        {
          pid: process.pid,
          admissionId,
          label: 'project-gate',
          project: 'demo-project',
          kind: 'gate',
          outcome: 'returned',
          interrupted: false,
          stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
        },
      ]);
    }
  });

  test('restores paused stands on command failure and on termination signal through withNodeRunPlace', async () => {
    const modes: readonly ('error' | 'signal')[] = ['error', 'signal'];
    for (const mode of modes) {
      const root = await tempRoot(`run-stand-pause-${mode}-`);
      await writePolicy(root);
      const recordsDirectory = path.join(root, 'release-memory-pauses');
      const fake = fakeSystemd({
        online: ['dev-frontend.service', 'dev-worker.service'],
        held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      });
      const events: string[] = [];

      const run = withNodeRunPlace({
        label: `suite-${mode}`,
        inside: async () => 'inside',
        unmanaged: async () => 'unmanaged',
        granted: async () => {
          events.push('granted');
          if (mode === 'signal') throw new TerminalCommandSignal('SIGTERM');
          throw new Error('suite-failed');
        },
        deps: {
          held: () => null,
          stop: async (scope) => {
            events.push(`scope-stopped:${scope.unit}`);
            return { status: 'stopped', unit: scope.unit };
          },
          take: async () => {
            const admitted = await admitRunPlaceHeadroom({
              budget: BUDGET,
              policyDirectory: root,
              recordsDirectory,
              otherRunsActive: false,
              report: () => {},
              measure: async () => ({
                availableMemoryBytes: fake
                  .currentOnline()
                  .includes('dev-frontend.service')
                  ? 5 * GIB
                  : 10 * GIB,
                freeDiskBytes: 20 * GIB,
              }),
              deps: { systemd: fake.systemd },
            });
            if (admitted.status !== 'admitted')
              throw new Error(`unexpected: ${admitted.status}`);
            return {
              status: 'granted',
              held: HELD,
              wrapper: ['systemd-run', '--scope', `--unit=${HELD.unit}`],
              memoryMb: BUDGET.memoryMb,
              release: async (options) => {
                await admitted.restore(options);
                events.push('stands-restored');
              },
            };
          },
        },
      });

      await expect(run).rejects.toThrow(
        mode === 'signal' ? 'terminal-command-caller-terminated' : 'suite-failed',
      );
      expect(events).toEqual([
        'granted',
        `scope-stopped:${HELD.unit}`,
        'stands-restored',
      ]);
      expect(fake.calls).toEqual([
        'stop:dev-frontend.service',
        'start:dev-frontend.service',
      ]);
      const history = await readPauseHistory(recordsDirectory);
      expect(history).toMatchObject([
        {
          outcome: 'returned',
          interrupted: mode === 'signal',
          detail: mode === 'signal' ? 'signal:SIGTERM' : null,
          stands: [{ name: 'dev-frontend.service' }],
        },
      ]);
    }
  });

  test('a shortage a program outside the queue made and ended lets the run in, with each stand stopped once', async () => {
    const shortFor = async (pausable: boolean, interrupted = false) => {
      const root = await tempRoot('run-stand-pause-passing-');
      await writePolicy(root);
      const fake = fakeSystemd({
        online: pausable
          ? ['dev-frontend.service', 'dev-worker.service']
          : ['dev-worker.service'],
        held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      });
      const stopping = new AbortController();
      let asked = 0;
      const lines: string[] = [];
      const outcome = admitRunPlaceHeadroom({
        budget: BUDGET,
        policyDirectory: root,
        recordsDirectory: path.join(root, 'release-memory-pauses'),
        otherRunsActive: false,
        report: (line) => lines.push(line),
        signal: stopping.signal,
        measure: async () => {
          asked += 1;
          if (interrupted && asked === 4) stopping.abort(new Error('stopped by hand'));
          return {
            availableMemoryBytes: (asked > 4 && !interrupted ? 40 : 1) * GIB,
            freeDiskBytes: 20 * GIB,
          };
        },
        deps: { systemd: fake.systemd, shortage: { outlastMs: 30_000, everyMs: 5 } },
      });
      return { outcome, fake, lines };
    };
    const passed = await shortFor(true);
    const outcome = await passed.outcome;
    expect(outcome.status).toBe('admitted');
    expect(passed.fake.calls).toEqual(['stop:dev-frontend.service']);
    expect(passed.lines.filter((line) => line.includes('still short'))).toHaveLength(1);
    if (outcome.status === 'admitted') await outcome.restore();
    expect(passed.fake.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);

    /* With no stand to pause the shortage passes the same way. */
    const alone = await shortFor(false);
    expect((await alone.outcome).status).toBe('admitted');
    expect(alone.fake.calls).toEqual([]);

    /* Ctrl-C while it is measured gives the stands back. */
    const stopped = await shortFor(true, true);
    await expect(stopped.outcome).rejects.toThrow('stopped by hand');
    expect(stopped.fake.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);
  });

  test('refuses naming non-pausable stands when memory stays short and no other run holds a place', async () => {
    const root = await tempRoot('run-stand-pause-refused-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    const fake = fakeSystemd({
      online: ['dev-frontend.service', 'dev-worker.service', 'unlisted-service.service'],
      held: [
        'dev-frontend.service',
        'dev-backend.service',
        'dev-worker.service',
        'unlisted-service.service',
      ],
    });

    const outcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: 5 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: { systemd: fake.systemd, shortage: { outlastMs: 20, everyMs: 5 } },
    });

    expect(outcome.status).toBe('refused');
    if (outcome.status === 'refused') {
      expect(outcome.message).toContain('run-headroom-insufficient');
      expect(outcome.message).toContain('dev-worker.service');
      expect(outcome.message).toContain('unlisted-service.service');
      expect(outcome.message).toContain('Waiting will not free this memory');
    }
    /* Paused stand was immediately restored after re-measure failed. */
    expect(fake.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);
  });

  test('still waits when another run holds memory and does not pause stands on disk-only shortage', async () => {
    const root = await tempRoot('run-stand-pause-busy-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');

    const busyOtherRun = fakeSystemd({
      online: ['dev-frontend.service', 'dev-worker.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });
    const memoryBusy = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: true,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: 5 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: { systemd: busyOtherRun.systemd },
    });
    expect(memoryBusy.status).toBe('busy');
    expect(busyOtherRun.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);

    const diskOnly = fakeSystemd({
      online: ['dev-frontend.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });
    const diskOutcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: 12 * GIB,
        freeDiskBytes: 128 * 1_024 * 1_024,
      }),
      deps: { systemd: diskOnly.systemd },
    });
    expect(diskOutcome.status).toBe('busy');
    expect(diskOnly.calls).toEqual([]);
  });

  managedTest(
    'takeNodeRunPlace forwards admissionId, label, project, and kind into admitRunPlaceHeadroom and context/<pid>.json',
    async () => {
      const root = await tempRoot('run-place-pause-context-');
      const policyDirectory = path.join(root, 'etc/stitchdevkit');
      const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
      await mkdir(policyDirectory, { recursive: true });
      await mkdir(stateRoot, { recursive: true });

      const profileFile = path.join(policyDirectory, 'profile.json');
      await writeFile(
        profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'test-node',
          environment: 'test',
          stateRoot,
        }),
      );
      await writeNodeSettings(policyDirectory, {
        'queue-folder': stateRoot,
        places: 1,
        'run-budget': { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 },
        ...(AVAILABLE_RUN_MANAGER === 'system'
          ? { 'run-slice': { slice: 'system.slice' } }
          : {}),
      });
      await writePolicy(policyDirectory);

      const fake = fakeSystemd({
        online: ['dev-frontend.service', 'dev-worker.service'],
        held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      });
      const place = await takeNodeRunPlace({
        label: 'forwarded-gate',
        project: 'forwarded-project',
        kind: 'gate',
        profileFile,
        report: () => {},
        headroomDeps: {
          systemd: fake.systemd,
          measure: async () => ({
            availableMemoryBytes: fake.currentOnline().includes('dev-frontend.service')
              ? 5 * GIB
              : 10 * GIB,
            freeDiskBytes: 20 * GIB,
          }),
        },
      });
      expect(place.status).toBe('granted');
      if (place.status !== 'granted') return;

      try {
        expect(place.admissionId).toBeString();
        const contextFile = path.join(
          stateRoot,
          RELEASE_MEMORY_PAUSES,
          PAUSE_CONTEXT_DIRECTORY,
          `${process.pid}.json`,
        );
        expect(JSON.parse(await readFile(contextFile, 'utf8'))).toMatchObject({
          schema: 'release-memory-pause-context/v1',
          pid: process.pid,
          admissionId: place.admissionId,
          label: 'forwarded-gate',
          project: 'forwarded-project',
          kind: 'gate',
          reasons: { 'dev-frontend.service': 'dev server holds 3 GiB' },
        });

        const snapshot = await readNodeMemoryPauses({ profileFile });
        expect(snapshot.status).toBe('ok');
        if (snapshot.status === 'ok') {
          expect(snapshot.pauses).toMatchObject([
            {
              pid: process.pid,
              stands: ['dev-frontend.service'],
              state: 'active',
              admissionId: place.admissionId,
              label: 'forwarded-gate',
              project: 'forwarded-project',
              kind: 'gate',
              reasons: { 'dev-frontend.service': 'dev server holds 3 GiB' },
            },
          ]);
        }
      } finally {
        await place.release();
      }
      expect(fake.calls).toEqual([
        'stop:dev-frontend.service',
        'start:dev-frontend.service',
      ]);
    },
  );

  test('pauses stands incrementally in pauseSystemd order and stops as soon as headroom fits', async () => {
    const root = await tempRoot('run-stand-pause-incremental-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');

    /* Stopping dev-frontend.service alone raises memory from 6 GiB to 9 GiB (>= 8 GiB): dev-backend.service is untouched. */
    const sufficientAfterFirst = fakeSystemd({
      online: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });
    const firstOutcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => {
        const online = sufficientAfterFirst.currentOnline();
        const usedByStands =
          (online.includes('dev-frontend.service') ? 3 * GIB : 0) +
          (online.includes('dev-backend.service') ? 1 * GIB : 0);
        return {
          availableMemoryBytes: 10 * GIB - usedByStands,
          freeDiskBytes: 20 * GIB,
        };
      },
      deps: { systemd: sufficientAfterFirst.systemd },
    });
    expect(firstOutcome.status).toBe('admitted');
    expect(sufficientAfterFirst.calls).toEqual(['stop:dev-frontend.service']);
    expect(sufficientAfterFirst.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-worker.service',
    ]);
    if (firstOutcome.status === 'admitted') await firstOutcome.restore();
    expect(sufficientAfterFirst.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);
    const historyAfterFirst = await readPauseHistory(recordsDirectory);
    expect(historyAfterFirst[0]?.stands.map((entry) => entry.name)).toEqual([
      'dev-frontend.service',
    ]);

    /* Negative control: when dev-frontend.service alone only frees to 7.5 GiB (< 8 GiB), dev-backend.service is also paused. */
    const needsBothDir = path.join(root, 'records-both');
    const needsBoth = fakeSystemd({
      online: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });
    const secondOutcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: needsBothDir,
      otherRunsActive: false,
      report: () => {},
      measure: async () => {
        const online = needsBoth.currentOnline();
        const usedByStands =
          (online.includes('dev-frontend.service') ? 2.5 * GIB : 0) +
          (online.includes('dev-backend.service') ? 1 * GIB : 0);
        return {
          availableMemoryBytes: 8.5 * GIB - usedByStands,
          freeDiskBytes: 20 * GIB,
        };
      },
      deps: { systemd: needsBoth.systemd },
    });
    expect(secondOutcome.status).toBe('admitted');
    expect(needsBoth.calls).toEqual([
      'stop:dev-frontend.service',
      'stop:dev-backend.service',
    ]);
    expect(needsBoth.currentOnline()).toEqual(['dev-worker.service']);
    if (secondOutcome.status === 'admitted') await secondOutcome.restore();
    expect(needsBoth.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-frontend.service',
      'dev-worker.service',
    ]);
  });

  test('restores already-paused stands immediately when a mid-pause stop fails or signal aborts', async () => {
    const root = await tempRoot('run-stand-pause-mid-abort-');
    await writePolicy(root);
    const policy = writtenPolicy(root);

    /* Case 1: second stand stop throws -> first stand is restored and recorded as interrupted. */
    const stopFailRecords = path.join(root, 'stop-fail-records');
    const online1 = new Set(['dev-frontend.service', 'dev-backend.service']);
    const calls1: string[] = [];
    const systemdStopFail: SystemdStandControl = {
      online: async (units) => units.filter((unit) => online1.has(unit)),
      fallen: async () => [],
      held: async () => ['dev-frontend.service', 'dev-backend.service'],
      stop: async (units) => {
        calls1.push(`stop:${units.join(',')}`);
        if (units.includes('dev-backend.service')) {
          throw new Error('systemctl stop dev-backend.service failed');
        }
        for (const unit of units) online1.delete(unit);
      },
      start: async (units) => {
        calls1.push(`start:${units.join(',')}`);
        for (const unit of units) online1.add(unit);
      },
      sliceServices: async () => ['dev-frontend.service', 'dev-backend.service'],
    };
    await expect(
      pauseStandsForRun({
        memory: policy,
        systemd: systemdStopFail,
        report: () => {},
        records: stopFailRecords,
        stopWhen: async () => false,
      }),
    ).rejects.toThrow('systemctl stop dev-backend.service failed');
    expect([...online1].sort()).toEqual(['dev-backend.service', 'dev-frontend.service']);
    expect(calls1).toEqual([
      'stop:dev-frontend.service',
      'stop:dev-backend.service',
      'start:dev-frontend.service',
    ]);
    expect(await readPauseHistory(stopFailRecords)).toMatchObject([
      {
        outcome: 'returned',
        interrupted: true,
        stands: [{ name: 'dev-frontend.service' }],
      },
      {
        outcome: 'started-externally',
        interrupted: true,
        stands: [{ name: 'dev-backend.service' }],
      },
    ]);

    /* Case 2: signal aborts after first stand -> first stand is restored with signal detail, second never stopped. */
    const abortRecords = path.join(root, 'abort-records');
    const fakeAbort = fakeSystemd({
      online: ['dev-frontend.service', 'dev-backend.service'],
      held: ['dev-frontend.service', 'dev-backend.service'],
    });
    const controller = new AbortController();
    await expect(
      pauseStandsForRun({
        memory: policy,
        systemd: fakeAbort.systemd,
        report: () => {},
        records: abortRecords,
        signal: controller.signal,
        stopWhen: async () => {
          controller.abort(new TerminalCommandSignal('SIGTERM'));
          return false;
        },
      }),
    ).rejects.toThrow('terminal-command-caller-terminated');
    expect(fakeAbort.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);
    expect(fakeAbort.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-frontend.service',
    ]);
    expect(await readPauseHistory(abortRecords)).toMatchObject([
      {
        outcome: 'returned',
        interrupted: true,
        detail: 'signal:SIGTERM',
        stands: [{ name: 'dev-frontend.service' }],
      },
    ]);
  });

  test('records left-down and keeps only failed stands in pause record when restore or recovery start fails', async () => {
    const root = await tempRoot('run-stand-start-failed-');
    await writePolicy(root);
    const policy = writtenPolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');

    const online = new Set(['dev-frontend.service', 'dev-backend.service']);
    let failBackendStart = true;
    const systemdPartialFail: SystemdStandControl = {
      online: async (units) => units.filter((unit) => online.has(unit)),
      fallen: async () => [],
      held: async () => ['dev-frontend.service', 'dev-backend.service'],
      stop: async (units) => {
        for (const unit of units) online.delete(unit);
      },
      start: async (units) => {
        for (const unit of units) {
          if (unit === 'dev-backend.service' && failBackendStart) {
            throw new Error('systemctl start dev-backend.service failed');
          }
          online.add(unit);
        }
      },
      sliceServices: async () => ['dev-frontend.service', 'dev-backend.service'],
    };
    const reports: string[] = [];
    const session = await pauseStandsForRun({
      memory: policy,
      systemd: systemdPartialFail,
      report: (line) => reports.push(line),
      records: recordsDirectory,
      runContext: {
        admissionId: '88888888-8888-4888-8888-888888888888',
        label: 'interrupted-gate',
        project: 'demo-project',
        kind: 'gate',
      },
    });
    await expect(
      session.restore({ interrupted: true, detail: 'signal:SIGTERM' }),
    ).rejects.toThrow('systemctl start dev-backend.service failed');

    /* dev-frontend.service started and recorded returned; dev-backend.service recorded left-down and kept in <pid>.json. */
    expect(
      reports.some((line) => line.includes('ALERT — dev-backend.service left down')),
    ).toBe(true);
    const historyAfterRestoreFail = await readPauseHistory(recordsDirectory);
    expect(
      historyAfterRestoreFail.find((entry) => entry.outcome === 'left-down'),
    ).toMatchObject({
      interrupted: true,
      stands: [{ name: 'dev-backend.service' }],
      detail: 'restore-start-failed: systemctl start dev-backend.service failed',
    });
    expect(
      historyAfterRestoreFail.find((entry) => entry.outcome === 'returned'),
    ).toMatchObject({
      interrupted: true,
      detail: 'signal:SIGTERM',
      stands: [{ name: 'dev-frontend.service' }],
    });
    const recordOnDisk = JSON.parse(
      await readFile(path.join(recordsDirectory, `${process.pid}.json`), 'utf8'),
    );
    expect(recordOnDisk.stands).toEqual(['dev-backend.service']);
    expect(recordOnDisk.returnedAt).toBeUndefined();

    /* When recovery also fails to start dev-backend.service, recovery-start-failed is logged and record stays. */
    await expect(
      recoverReleaseMemoryPause({
        records: recordsDirectory,
        systemd: systemdPartialFail,
        report: () => {},
        owner: async () => 'gone',
      }),
    ).rejects.toThrow('release-memory-return-failed: dev-backend.service');
    const historyAfterRecoverFail = await readPauseHistory(recordsDirectory);
    expect(
      historyAfterRecoverFail.some(
        (entry) =>
          entry.outcome === 'left-down' &&
          entry.detail ===
            'recovery-start-failed: systemctl start dev-backend.service failed',
      ),
    ).toBe(true);

    /* Once systemd succeeds, recovery restarts dev-backend.service and clears the record. */
    failBackendStart = false;
    const recovered = await recoverReleaseMemoryPause({
      records: recordsDirectory,
      systemd: systemdPartialFail,
      report: () => {},
      owner: async () => 'gone',
    });
    expect(recovered).toEqual(['dev-backend.service']);
    expect([...online].sort()).toEqual(['dev-backend.service', 'dev-frontend.service']);
  });

  managedTest(
    'takeNodeRunPlace with memoryMb skips pausing stands when live headroom fits, pauses when short, and refuses above ceiling',
    async () => {
      const root = await tempRoot('run-place-memory-mb-');
      const policyDirectory = path.join(root, 'etc/stitchdevkit');
      const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
      await mkdir(policyDirectory, { recursive: true });
      await mkdir(stateRoot, { recursive: true });

      const profileFile = path.join(policyDirectory, 'profile.json');
      await writeFile(
        profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'test-node',
          environment: 'test',
          stateRoot,
        }),
      );
      await writeNodeSettings(policyDirectory, {
        'queue-folder': stateRoot,
        places: 1,
        'run-budget': { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 },
        ...(AVAILABLE_RUN_MANAGER === 'system'
          ? { 'run-slice': { slice: 'system.slice' } }
          : {}),
      });
      await writePolicy(policyDirectory);

      /* Fits in 5 GiB live memory with memoryMb: 4096 -> zero stands paused, MemoryMax=4096M applied. */
      const fakeFits = fakeSystemd({
        online: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
        held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      });
      const fitsPlace = await takeNodeRunPlace({
        label: 'short-check',
        project: 'demo-project',
        kind: 'quality',
        memoryMb: 4_096,
        profileFile,
        report: () => {},
        headroomDeps: {
          systemd: fakeFits.systemd,
          measure: async () => ({
            availableMemoryBytes: 5 * GIB,
            freeDiskBytes: 20 * GIB,
          }),
        },
      });
      expect(fitsPlace.status).toBe('granted');
      if (fitsPlace.status === 'granted') {
        try {
          expect(fitsPlace.memoryMb).toBe(4_096);
          expect(fitsPlace.wrapper).toContain('--property=MemoryMax=4096M');
          expect(fakeFits.calls).toEqual([]);
        } finally {
          await fitsPlace.release();
        }
      }

      /* Negative control 1: same quality kind with only 2 GiB live memory still pauses a stand by measurement. */
      const fakeShort = fakeSystemd({
        online: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
        held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      });
      const shortPlace = await takeNodeRunPlace({
        label: 'short-check-tight',
        project: 'demo-project',
        kind: 'quality',
        memoryMb: 4_096,
        profileFile,
        report: () => {},
        headroomDeps: {
          systemd: fakeShort.systemd,
          measure: async () => ({
            availableMemoryBytes: fakeShort
              .currentOnline()
              .includes('dev-frontend.service')
              ? 2 * GIB
              : 5 * GIB,
            freeDiskBytes: 20 * GIB,
          }),
        },
      });
      expect(shortPlace.status).toBe('granted');
      if (shortPlace.status === 'granted') {
        try {
          expect(fakeShort.calls).toEqual(['stop:dev-frontend.service']);
          expect(fakeShort.currentOnline()).toEqual([
            'dev-backend.service',
            'dev-worker.service',
          ]);
        } finally {
          await shortPlace.release();
        }
      }
      expect(fakeShort.calls).toEqual([
        'stop:dev-frontend.service',
        'start:dev-frontend.service',
      ]);

      /* Negative control 2: requesting above node policy ceiling refuses with run-workload-budget-exceeded. */
      const exceeded = await takeNodeRunPlace({
        label: 'too-large',
        project: 'demo-project',
        kind: 'quality',
        memoryMb: 12_288,
        profileFile,
        report: () => {},
      });
      expect(exceeded.status).toBe('refused');
      if (exceeded.status === 'refused') {
        expect(exceeded.message).toContain('run-workload-budget-exceeded');
      }
    },
  );

  test('adopts orphaned pauseSystemd stands without waking them before headroom measurement, and restores on completion or refusal', async () => {
    const root = await tempRoot('run-stand-pause-adopt-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    await mkdir(recordsDirectory, { recursive: true });

    /* Dead predecessor left dev-frontend.service and a removed stand paused without returning them. */
    const orphanPid = 999_991;
    await writeFile(
      path.join(recordsDirectory, `${orphanPid}.json`),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: orphanPid,
        process: {
          platform: 'linux',
          bootId: 'dead-boot-id',
          namespace: 'pid:[1]',
          startId: '1',
        },
        stands: ['dev-frontend.service', 'retired-stand.service'],
        standKinds: {
          'dev-frontend.service': 'systemd',
          'retired-stand.service': 'systemd',
        },
        pausedAt: '2026-12-06T04:55:31.863Z',
      }),
    );

    const fake = fakeSystemd({
      online: ['dev-backend.service', 'dev-worker.service'],
      held: [
        'dev-frontend.service',
        'dev-backend.service',
        'dev-worker.service',
        'retired-stand.service',
      ],
    });
    const reports: string[] = [];
    const admissionId = '44444444-4444-4444-8444-444444444444';
    const outcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: (line) => reports.push(line),
      measure: async () => ({
        availableMemoryBytes: fake.currentOnline().includes('dev-frontend.service')
          ? 5 * GIB
          : 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      runContext: {
        admissionId,
        label: 'adopting-gate',
        project: 'demo-project',
        kind: 'gate',
      },
      deps: {
        systemd: fake.systemd,
        prepareStands: (input) =>
          prepareHeadroomStands({ ...input, owner: async () => 'gone' }),
      },
    });

    expect(outcome.status).toBe('admitted');
    /* dev-frontend.service was adopted without ever calling systemctl start; retired-stand.service (not in pauseSystemd) was recovered. */
    expect(fake.calls).toEqual(['start:retired-stand.service']);
    expect(fake.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-worker.service',
      'retired-stand.service',
    ]);
    expect(
      reports.some((line) =>
        line.includes(
          'adopted paused stand(s) dev-frontend.service from exited process 999991',
        ),
      ),
    ).toBe(true);

    const snapshot = await readNodeMemoryPauses({
      recordsDirectory,
      policyDirectory: root,
    });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.pauses).toHaveLength(1);
      expect(snapshot.pauses[0]).toMatchObject({
        pid: process.pid,
        stands: ['dev-frontend.service'],
        state: 'active',
        admissionId,
        label: 'adopting-gate',
      });
    }

    if (outcome.status === 'admitted') await outcome.restore();
    expect(fake.calls).toEqual([
      'start:retired-stand.service',
      'start:dev-frontend.service',
    ]);
    expect(fake.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-frontend.service',
      'dev-worker.service',
      'retired-stand.service',
    ]);

    /* Negative control: adopting an orphan when disk is short immediately restores the orphaned stand before waiting. */
    const diskRecords = path.join(root, 'disk-orphan-records');
    await mkdir(diskRecords, { recursive: true });
    await writeFile(
      path.join(diskRecords, `${orphanPid}.json`),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: orphanPid,
        process: {
          platform: 'linux',
          bootId: 'dead-boot-id',
          namespace: 'pid:[1]',
          startId: '2',
        },
        stands: ['dev-frontend.service'],
        standKinds: { 'dev-frontend.service': 'systemd' },
        pausedAt: '2026-12-06T04:55:31.863Z',
      }),
    );
    const fakeDisk = fakeSystemd({
      online: ['dev-worker.service'],
      held: ['dev-frontend.service', 'dev-worker.service'],
    });
    const diskOutcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: diskRecords,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: 12 * GIB,
        freeDiskBytes: 64 * 1_024 * 1_024,
      }),
      deps: {
        systemd: fakeDisk.systemd,
        prepareStands: (input) =>
          prepareHeadroomStands({ ...input, owner: async () => 'gone' }),
      },
    });
    expect(diskOutcome.status).toBe('busy');
    expect(fakeDisk.calls).toEqual(['start:dev-frontend.service']);
    expect(fakeDisk.currentOnline()).toEqual([
      'dev-frontend.service',
      'dev-worker.service',
    ]);

    /* Adopting an orphan when still short of memory keeps the orphan paused and pauses additional stands incrementally. */
    const comboRecords = path.join(root, 'combo-orphan-records');
    await mkdir(comboRecords, { recursive: true });
    await writeFile(
      path.join(comboRecords, `${orphanPid}.json`),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: orphanPid,
        process: {
          platform: 'linux',
          bootId: 'dead-boot-id',
          namespace: 'pid:[1]',
          startId: '3',
        },
        stands: ['dev-frontend.service'],
        standKinds: { 'dev-frontend.service': 'systemd' },
        pausedAt: '2026-12-06T04:55:31.863Z',
      }),
    );
    const fakeCombo = fakeSystemd({
      online: ['dev-backend.service', 'dev-worker.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });
    const comboOutcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: comboRecords,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: fakeCombo.currentOnline().includes('dev-backend.service')
          ? 7 * GIB
          : 9 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: {
        systemd: fakeCombo.systemd,
        prepareStands: (input) =>
          prepareHeadroomStands({ ...input, owner: async () => 'gone' }),
      },
    });
    expect(comboOutcome.status).toBe('admitted');
    expect(fakeCombo.calls).toEqual(['stop:dev-backend.service']);
    expect(fakeCombo.currentOnline()).toEqual(['dev-worker.service']);
    if (comboOutcome.status === 'admitted') await comboOutcome.restore();
    expect(fakeCombo.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-frontend.service',
      'dev-worker.service',
    ]);
  });

  test('re-pauses recently returned stands inside STAND_WARMUP_MS despite cold RSS, and leaves warm stands alone once past warmup', async () => {
    const root = await tempRoot('run-stand-pause-warmup-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    const fake = fakeSystemd({
      online: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
      held: ['dev-frontend.service', 'dev-backend.service', 'dev-worker.service'],
    });

    /* Run 1 pauses dev-frontend.service and restores it cleanly. */
    const run1 = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: fake.currentOnline().includes('dev-frontend.service')
          ? 6 * GIB
          : 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: { systemd: fake.systemd },
    });
    expect(run1.status).toBe('admitted');
    if (run1.status === 'admitted') await run1.restore();
    expect(fake.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);

    const returnedAtMs = Date.now();

    /* Run 2 enters 10 s later while dev-frontend.service is cold (measure reports fake 10 GiB available): must re-pause dev-frontend.service, not dev-backend.service. */
    fake.calls.length = 0;
    const run2Reports: string[] = [];
    const run2 = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: (line) => run2Reports.push(line),
      measure: async () => ({
        availableMemoryBytes: 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: {
        systemd: fake.systemd,
        now: () => returnedAtMs + 10_000,
      },
    });
    expect(run2.status).toBe('admitted');
    expect(fake.calls).toEqual(['stop:dev-frontend.service']);
    expect(fake.currentOnline()).toEqual(['dev-backend.service', 'dev-worker.service']);
    expect(
      run2Reports.some((line) =>
        line.includes(
          'pausing recently returned stand(s) still warming up (dev-frontend.service)',
        ),
      ),
    ).toBe(true);
    if (run2.status === 'admitted') await run2.restore();
    expect(fake.calls).toEqual([
      'stop:dev-frontend.service',
      'start:dev-frontend.service',
    ]);

    /* Run 3 enters 45 s after Run 2 returned (past 30 s settle window, still inside 120 s warmup window via history.jsonl): still re-pauses dev-frontend.service. */
    const run2ReturnedMs = Date.now();
    fake.calls.length = 0;
    const run3 = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: {
        systemd: fake.systemd,
        now: () => run2ReturnedMs + 45_000,
      },
    });
    expect(run3.status).toBe('admitted');
    expect(fake.calls).toEqual(['stop:dev-frontend.service']);
    if (run3.status === 'admitted') await run3.restore();

    /* Negative control: once past STAND_WARMUP_MS and true warm memory fits, Run 4 admits without pausing any stand. */
    const run3ReturnedMs = Date.now();
    fake.calls.length = 0;
    const run4 = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: {
        systemd: fake.systemd,
        now: () => run3ReturnedMs + STAND_WARMUP_MS + 5_000,
      },
    });
    expect(run4.status).toBe('admitted');
    expect(fake.calls).toEqual([]);
    expect(fake.currentOnline()).toEqual([
      'dev-backend.service',
      'dev-frontend.service',
      'dev-worker.service',
    ]);
    if (run4.status === 'admitted') await run4.restore();
    expect(fake.calls).toEqual([]);
  });
});
