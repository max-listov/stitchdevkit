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
  type Pm2Control,
  pauseStandsForRun,
  RELEASE_MEMORY_PAUSES,
  recoverReleaseMemoryPause,
} from '../src/node/memory/stand-pause.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';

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

function fakePm2(input: { online: string[]; held?: string[] }): {
  pm2: Pm2Control;
  calls: string[];
  currentOnline: () => string[];
} {
  const online = new Set(input.online);
  const held = input.held ?? [...input.online];
  const calls: string[] = [];
  return {
    calls,
    currentOnline: () => [...online].sort(),
    pm2: {
      online: async (names) => names.filter((name) => online.has(name)),
      fallen: async () => [],
      held: async () => [...held],
      stop: async (names) => {
        calls.push(`stop:${names.join(',')}`);
        for (const name of names) online.delete(name);
      },
      start: async (names) => {
        calls.push(`start:${names.join(',')}`);
        for (const name of names) online.add(name);
      },
    },
  };
}

async function writePolicy(policyDir: string) {
  await writeFile(
    path.join(policyDir, 'release-memory.json'),
    JSON.stringify({
      schema: 'release-memory/v1',
      pausePm2: [
        { name: 'dev-frontend', reason: 'dev server holds 3 GiB' },
        { name: 'dev-backend', reason: 'dev API holds 1 GiB' },
      ],
      keepPm2: [{ name: 'dev-worker', reason: 'slow kill_timeout' }],
    }),
  );
}

describe('a heavy run short of memory from stands pauses them like a release', () => {
  test('pauses online pausePm2 stands, records the pause for observers, re-measures, and restores on success', async () => {
    const root = await tempRoot('run-stand-pause-ok-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    const fake = fakePm2({
      online: ['dev-frontend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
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
          availableMemoryBytes: fake.currentOnline().includes('dev-frontend')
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
      deps: { pm2: fake.pm2 },
    });

    expect(outcome.status).toBe('admitted');
    expect(measures).toBe(2);
    expect(fake.calls).toEqual(['stop:dev-frontend']);
    expect(fake.currentOnline()).toEqual(['dev-worker']);

    /* Calling with only `recordsDirectory` stays isolated from host `/etc/stitchdevkit` and `/var/lib/stitchdevkit`. */
    const isolatedSnapshot = await readNodeMemoryPauses({ recordsDirectory });
    expect(isolatedSnapshot.status).toBe('ok');
    if (isolatedSnapshot.status === 'ok') {
      expect(isolatedSnapshot.configuredStands).toEqual([]);
      expect(isolatedSnapshot.pauses).toHaveLength(1);
      expect(isolatedSnapshot.pauses[0]).toMatchObject({
        pid: process.pid,
        stands: ['dev-frontend'],
        returnedAt: null,
        state: 'active',
        admissionId,
        label: 'project-gate',
        project: 'demo-project',
        kind: 'gate',
        reasons: { 'dev-frontend': 'dev server holds 3 GiB' },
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
        { name: 'dev-frontend', reason: 'dev server holds 3 GiB' },
        { name: 'dev-backend', reason: 'dev API holds 1 GiB' },
      ]);
      expect(activeSnapshot.pauses).toHaveLength(1);
      expect(activeSnapshot.pauses[0]).toMatchObject({
        pid: process.pid,
        stands: ['dev-frontend'],
        returnedAt: null,
        state: 'active',
        admissionId,
        label: 'project-gate',
        project: 'demo-project',
        kind: 'gate',
        reasons: { 'dev-frontend': 'dev server holds 3 GiB' },
      });
    }

    if (outcome.status === 'admitted') await outcome.restore();
    expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);
    expect(fake.currentOnline()).toEqual(['dev-frontend', 'dev-worker']);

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
          stands: [{ name: 'dev-frontend', reason: 'dev server holds 3 GiB' }],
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
      const fake = fakePm2({
        online: ['dev-frontend', 'dev-worker'],
        held: ['dev-frontend', 'dev-backend', 'dev-worker'],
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
                availableMemoryBytes: fake.currentOnline().includes('dev-frontend')
                  ? 5 * GIB
                  : 10 * GIB,
                freeDiskBytes: 20 * GIB,
              }),
              deps: { pm2: fake.pm2 },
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
      expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);
      const history = await readPauseHistory(recordsDirectory);
      expect(history).toMatchObject([
        {
          outcome: 'returned',
          interrupted: mode === 'signal',
          detail: mode === 'signal' ? 'signal:SIGTERM' : null,
          stands: [{ name: 'dev-frontend' }],
        },
      ]);
    }
  });

  test('refuses immediately naming non-pausable stands when memory stays short and no other run holds a place', async () => {
    const root = await tempRoot('run-stand-pause-refused-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    const fake = fakePm2({
      online: ['dev-frontend', 'dev-worker', 'unlisted-service'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker', 'unlisted-service'],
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
      deps: { pm2: fake.pm2 },
    });

    expect(outcome.status).toBe('refused');
    if (outcome.status === 'refused') {
      expect(outcome.message).toContain('run-headroom-insufficient');
      expect(outcome.message).toContain('dev-worker');
      expect(outcome.message).toContain('unlisted-service');
      expect(outcome.message).toContain('Waiting will not free this memory');
    }
    /* Paused stand was immediately restored after re-measure failed. */
    expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);
  });

  test('still waits when another run holds memory and does not pause stands on disk-only shortage', async () => {
    const root = await tempRoot('run-stand-pause-busy-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');

    const busyOtherRun = fakePm2({
      online: ['dev-frontend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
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
      deps: { pm2: busyOtherRun.pm2 },
    });
    expect(memoryBusy.status).toBe('busy');
    expect(busyOtherRun.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);

    const diskOnly = fakePm2({
      online: ['dev-frontend'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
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
      deps: { pm2: diskOnly.pm2 },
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

      const profileFile = path.join(policyDirectory, 'apps-profile.json');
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
      await writeFile(
        path.join(policyDirectory, 'run-envelope.json'),
        JSON.stringify({
          schema: 'node-run-envelope/v2',
          policy: {
            admissionRoot: stateRoot,
            concurrentRuns: 1,
            budget: { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 },
            ...(AVAILABLE_RUN_MANAGER === 'system'
              ? { placement: { manager: 'system', slice: 'system.slice' } }
              : {}),
          },
        }),
      );
      await writePolicy(policyDirectory);

      const fake = fakePm2({
        online: ['dev-frontend', 'dev-worker'],
        held: ['dev-frontend', 'dev-backend', 'dev-worker'],
      });
      const place = await takeNodeRunPlace({
        label: 'forwarded-gate',
        project: 'forwarded-project',
        kind: 'gate',
        profileFile,
        report: () => {},
        headroomDeps: {
          pm2: fake.pm2,
          measure: async () => ({
            availableMemoryBytes: fake.currentOnline().includes('dev-frontend')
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
          reasons: { 'dev-frontend': 'dev server holds 3 GiB' },
        });

        const snapshot = await readNodeMemoryPauses({ profileFile });
        expect(snapshot.status).toBe('ok');
        if (snapshot.status === 'ok') {
          expect(snapshot.pauses).toMatchObject([
            {
              pid: process.pid,
              stands: ['dev-frontend'],
              state: 'active',
              admissionId: place.admissionId,
              label: 'forwarded-gate',
              project: 'forwarded-project',
              kind: 'gate',
              reasons: { 'dev-frontend': 'dev server holds 3 GiB' },
            },
          ]);
        }
      } finally {
        await place.release();
      }
      expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);
    },
  );

  test('pauses stands incrementally in pausePm2 order and stops as soon as headroom fits', async () => {
    const root = await tempRoot('run-stand-pause-incremental-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');

    /* Stopping dev-frontend alone raises memory from 6 GiB to 9 GiB (>= 8 GiB): dev-backend is untouched. */
    const sufficientAfterFirst = fakePm2({
      online: ['dev-frontend', 'dev-backend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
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
          (online.includes('dev-frontend') ? 3 * GIB : 0) +
          (online.includes('dev-backend') ? 1 * GIB : 0);
        return {
          availableMemoryBytes: 10 * GIB - usedByStands,
          freeDiskBytes: 20 * GIB,
        };
      },
      deps: { pm2: sufficientAfterFirst.pm2 },
    });
    expect(firstOutcome.status).toBe('admitted');
    expect(sufficientAfterFirst.calls).toEqual(['stop:dev-frontend']);
    expect(sufficientAfterFirst.currentOnline()).toEqual(['dev-backend', 'dev-worker']);
    if (firstOutcome.status === 'admitted') await firstOutcome.restore();
    expect(sufficientAfterFirst.calls).toEqual([
      'stop:dev-frontend',
      'start:dev-frontend',
    ]);
    const historyAfterFirst = await readPauseHistory(recordsDirectory);
    expect(historyAfterFirst[0]?.stands.map((entry) => entry.name)).toEqual([
      'dev-frontend',
    ]);

    /* Negative control: when dev-frontend alone only frees to 7.5 GiB (< 8 GiB), dev-backend is also paused. */
    const needsBothDir = path.join(root, 'records-both');
    const needsBoth = fakePm2({
      online: ['dev-frontend', 'dev-backend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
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
          (online.includes('dev-frontend') ? 2.5 * GIB : 0) +
          (online.includes('dev-backend') ? 1 * GIB : 0);
        return {
          availableMemoryBytes: 8.5 * GIB - usedByStands,
          freeDiskBytes: 20 * GIB,
        };
      },
      deps: { pm2: needsBoth.pm2 },
    });
    expect(secondOutcome.status).toBe('admitted');
    expect(needsBoth.calls).toEqual(['stop:dev-frontend', 'stop:dev-backend']);
    expect(needsBoth.currentOnline()).toEqual(['dev-worker']);
    if (secondOutcome.status === 'admitted') await secondOutcome.restore();
    expect(needsBoth.currentOnline()).toEqual([
      'dev-backend',
      'dev-frontend',
      'dev-worker',
    ]);
  });

  test('restores already-paused stands immediately when a mid-pause stop fails or signal aborts', async () => {
    const root = await tempRoot('run-stand-pause-mid-abort-');
    await writePolicy(root);
    const policy = JSON.parse(
      await readFile(path.join(root, 'release-memory.json'), 'utf8'),
    );

    /* Case 1: second stand stop throws -> first stand is restored and recorded as interrupted. */
    const stopFailRecords = path.join(root, 'stop-fail-records');
    const online1 = new Set(['dev-frontend', 'dev-backend']);
    const calls1: string[] = [];
    const pm2StopFail: Pm2Control = {
      online: async (names) => names.filter((name) => online1.has(name)),
      fallen: async () => [],
      held: async () => ['dev-frontend', 'dev-backend'],
      stop: async (names) => {
        calls1.push(`stop:${names.join(',')}`);
        if (names.includes('dev-backend')) throw new Error('pm2 stop dev-backend failed');
        for (const name of names) online1.delete(name);
      },
      start: async (names) => {
        calls1.push(`start:${names.join(',')}`);
        for (const name of names) online1.add(name);
      },
    };
    await expect(
      pauseStandsForRun({
        memory: policy,
        pm2: pm2StopFail,
        report: () => {},
        records: stopFailRecords,
        stopWhen: async () => false,
      }),
    ).rejects.toThrow('pm2 stop dev-backend failed');
    expect([...online1].sort()).toEqual(['dev-backend', 'dev-frontend']);
    expect(calls1).toEqual([
      'stop:dev-frontend',
      'stop:dev-backend',
      'start:dev-frontend',
    ]);
    expect(await readPauseHistory(stopFailRecords)).toMatchObject([
      {
        outcome: 'returned',
        interrupted: true,
        stands: [{ name: 'dev-frontend' }],
      },
      {
        outcome: 'started-externally',
        interrupted: true,
        stands: [{ name: 'dev-backend' }],
      },
    ]);

    /* Case 2: signal aborts after first stand -> first stand is restored with signal detail, second never stopped. */
    const abortRecords = path.join(root, 'abort-records');
    const fakeAbort = fakePm2({
      online: ['dev-frontend', 'dev-backend'],
      held: ['dev-frontend', 'dev-backend'],
    });
    const controller = new AbortController();
    await expect(
      pauseStandsForRun({
        memory: policy,
        pm2: fakeAbort.pm2,
        report: () => {},
        records: abortRecords,
        signal: controller.signal,
        stopWhen: async () => {
          controller.abort(new TerminalCommandSignal('SIGTERM'));
          return false;
        },
      }),
    ).rejects.toThrow('terminal-command-caller-terminated');
    expect(fakeAbort.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);
    expect(fakeAbort.currentOnline()).toEqual(['dev-backend', 'dev-frontend']);
    expect(await readPauseHistory(abortRecords)).toMatchObject([
      {
        outcome: 'returned',
        interrupted: true,
        detail: 'signal:SIGTERM',
        stands: [{ name: 'dev-frontend' }],
      },
    ]);
  });

  test('records left-down and keeps only failed stands in pause record when restore or recovery start fails', async () => {
    const root = await tempRoot('run-stand-start-failed-');
    await writePolicy(root);
    const policy = JSON.parse(
      await readFile(path.join(root, 'release-memory.json'), 'utf8'),
    );
    const recordsDirectory = path.join(root, 'release-memory-pauses');

    const online = new Set(['dev-frontend', 'dev-backend']);
    let failBackendStart = true;
    const pm2PartialFail: Pm2Control = {
      online: async (names) => names.filter((name) => online.has(name)),
      fallen: async () => [],
      held: async () => ['dev-frontend', 'dev-backend'],
      stop: async (names) => {
        for (const name of names) online.delete(name);
      },
      start: async (names) => {
        for (const name of names) {
          if (name === 'dev-backend' && failBackendStart) {
            throw new Error('pm2 start dev-backend failed');
          }
          online.add(name);
        }
      },
    };
    const reports: string[] = [];
    const session = await pauseStandsForRun({
      memory: policy,
      pm2: pm2PartialFail,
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
    ).rejects.toThrow('pm2 start dev-backend failed');

    /* dev-frontend started and recorded returned; dev-backend recorded left-down and kept in <pid>.json. */
    expect(reports.some((line) => line.includes('ALERT — dev-backend left down'))).toBe(
      true,
    );
    const historyAfterRestoreFail = await readPauseHistory(recordsDirectory);
    expect(
      historyAfterRestoreFail.find((entry) => entry.outcome === 'left-down'),
    ).toMatchObject({
      interrupted: true,
      stands: [{ name: 'dev-backend' }],
      detail: 'restore-start-failed: pm2 start dev-backend failed',
    });
    expect(
      historyAfterRestoreFail.find((entry) => entry.outcome === 'returned'),
    ).toMatchObject({
      interrupted: true,
      detail: 'signal:SIGTERM',
      stands: [{ name: 'dev-frontend' }],
    });
    const recordOnDisk = JSON.parse(
      await readFile(path.join(recordsDirectory, `${process.pid}.json`), 'utf8'),
    );
    expect(recordOnDisk.stands).toEqual(['dev-backend']);
    expect(recordOnDisk.returnedAt).toBeUndefined();

    /* When recovery also fails to start dev-backend, recovery-start-failed is logged and record stays. */
    await expect(
      recoverReleaseMemoryPause({
        records: recordsDirectory,
        pm2: pm2PartialFail,
        report: () => {},
        owner: async () => 'gone',
      }),
    ).rejects.toThrow('release-memory-return-failed: dev-backend');
    const historyAfterRecoverFail = await readPauseHistory(recordsDirectory);
    expect(
      historyAfterRecoverFail.some(
        (entry) =>
          entry.outcome === 'left-down' &&
          entry.detail === 'recovery-start-failed: pm2 start dev-backend failed',
      ),
    ).toBe(true);

    /* Once PM2 succeeds, recovery restarts dev-backend and clears the record. */
    failBackendStart = false;
    const recovered = await recoverReleaseMemoryPause({
      records: recordsDirectory,
      pm2: pm2PartialFail,
      report: () => {},
      owner: async () => 'gone',
    });
    expect(recovered).toEqual(['dev-backend']);
    expect([...online].sort()).toEqual(['dev-backend', 'dev-frontend']);
  });

  managedTest(
    'takeNodeRunPlace with memoryMb skips pausing stands when live headroom fits, pauses when short, and refuses above ceiling',
    async () => {
      const root = await tempRoot('run-place-memory-mb-');
      const policyDirectory = path.join(root, 'etc/stitchdevkit');
      const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
      await mkdir(policyDirectory, { recursive: true });
      await mkdir(stateRoot, { recursive: true });

      const profileFile = path.join(policyDirectory, 'apps-profile.json');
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
      await writeFile(
        path.join(policyDirectory, 'run-envelope.json'),
        JSON.stringify({
          schema: 'node-run-envelope/v2',
          policy: {
            admissionRoot: stateRoot,
            concurrentRuns: 1,
            budget: { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 },
            ...(AVAILABLE_RUN_MANAGER === 'system'
              ? { placement: { manager: 'system', slice: 'system.slice' } }
              : {}),
          },
        }),
      );
      await writePolicy(policyDirectory);

      /* Fits in 5 GiB live memory with memoryMb: 4096 -> zero stands paused, MemoryMax=4096M applied. */
      const fakeFits = fakePm2({
        online: ['dev-frontend', 'dev-backend', 'dev-worker'],
        held: ['dev-frontend', 'dev-backend', 'dev-worker'],
      });
      const fitsPlace = await takeNodeRunPlace({
        label: 'short-check',
        project: 'demo-project',
        kind: 'quality',
        memoryMb: 4_096,
        profileFile,
        report: () => {},
        headroomDeps: {
          pm2: fakeFits.pm2,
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
      const fakeShort = fakePm2({
        online: ['dev-frontend', 'dev-backend', 'dev-worker'],
        held: ['dev-frontend', 'dev-backend', 'dev-worker'],
      });
      const shortPlace = await takeNodeRunPlace({
        label: 'short-check-tight',
        project: 'demo-project',
        kind: 'quality',
        memoryMb: 4_096,
        profileFile,
        report: () => {},
        headroomDeps: {
          pm2: fakeShort.pm2,
          measure: async () => ({
            availableMemoryBytes: fakeShort.currentOnline().includes('dev-frontend')
              ? 2 * GIB
              : 5 * GIB,
            freeDiskBytes: 20 * GIB,
          }),
        },
      });
      expect(shortPlace.status).toBe('granted');
      if (shortPlace.status === 'granted') {
        try {
          expect(fakeShort.calls).toEqual(['stop:dev-frontend']);
          expect(fakeShort.currentOnline()).toEqual(['dev-backend', 'dev-worker']);
        } finally {
          await shortPlace.release();
        }
      }
      expect(fakeShort.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);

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

  test('adopts orphaned pausePm2 stands without waking them before headroom measurement, and restores on completion or refusal', async () => {
    const root = await tempRoot('run-stand-pause-adopt-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    await mkdir(recordsDirectory, { recursive: true });

    /* Dead predecessor left dev-frontend and a removed stand paused without returning them. */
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
        stands: ['dev-frontend', 'retired-stand'],
        pausedAt: '2026-12-06T04:55:31.863Z',
      }),
    );

    const fake = fakePm2({
      online: ['dev-backend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker', 'retired-stand'],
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
        availableMemoryBytes: fake.currentOnline().includes('dev-frontend')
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
        pm2: fake.pm2,
        prepareStands: (input) =>
          prepareHeadroomStands({ ...input, owner: async () => 'gone' }),
      },
    });

    expect(outcome.status).toBe('admitted');
    /* dev-frontend was adopted without ever calling pm2 start; retired-stand (not in pausePm2) was recovered. */
    expect(fake.calls).toEqual(['start:retired-stand']);
    expect(fake.currentOnline()).toEqual(['dev-backend', 'dev-worker', 'retired-stand']);
    expect(
      reports.some((line) =>
        line.includes('adopted paused stand(s) dev-frontend from exited process 999991'),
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
        stands: ['dev-frontend'],
        state: 'active',
        admissionId,
        label: 'adopting-gate',
      });
    }

    if (outcome.status === 'admitted') await outcome.restore();
    expect(fake.calls).toEqual(['start:retired-stand', 'start:dev-frontend']);
    expect(fake.currentOnline()).toEqual([
      'dev-backend',
      'dev-frontend',
      'dev-worker',
      'retired-stand',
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
        stands: ['dev-frontend'],
        pausedAt: '2026-12-06T04:55:31.863Z',
      }),
    );
    const fakeDisk = fakePm2({
      online: ['dev-worker'],
      held: ['dev-frontend', 'dev-worker'],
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
        pm2: fakeDisk.pm2,
        prepareStands: (input) =>
          prepareHeadroomStands({ ...input, owner: async () => 'gone' }),
      },
    });
    expect(diskOutcome.status).toBe('busy');
    expect(fakeDisk.calls).toEqual(['start:dev-frontend']);
    expect(fakeDisk.currentOnline()).toEqual(['dev-frontend', 'dev-worker']);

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
        stands: ['dev-frontend'],
        pausedAt: '2026-12-06T04:55:31.863Z',
      }),
    );
    const fakeCombo = fakePm2({
      online: ['dev-backend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
    });
    const comboOutcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: comboRecords,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: fakeCombo.currentOnline().includes('dev-backend')
          ? 7 * GIB
          : 9 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: {
        pm2: fakeCombo.pm2,
        prepareStands: (input) =>
          prepareHeadroomStands({ ...input, owner: async () => 'gone' }),
      },
    });
    expect(comboOutcome.status).toBe('admitted');
    expect(fakeCombo.calls).toEqual(['stop:dev-backend']);
    expect(fakeCombo.currentOnline()).toEqual(['dev-worker']);
    if (comboOutcome.status === 'admitted') await comboOutcome.restore();
    expect(fakeCombo.currentOnline()).toEqual([
      'dev-backend',
      'dev-frontend',
      'dev-worker',
    ]);
  });

  test('re-pauses recently returned stands inside STAND_WARMUP_MS despite cold RSS, and leaves warm stands alone once past warmup', async () => {
    const root = await tempRoot('run-stand-pause-warmup-');
    await writePolicy(root);
    const recordsDirectory = path.join(root, 'release-memory-pauses');
    const fake = fakePm2({
      online: ['dev-frontend', 'dev-backend', 'dev-worker'],
      held: ['dev-frontend', 'dev-backend', 'dev-worker'],
    });

    /* Run 1 pauses dev-frontend and restores it cleanly. */
    const run1 = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: fake.currentOnline().includes('dev-frontend')
          ? 6 * GIB
          : 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: { pm2: fake.pm2 },
    });
    expect(run1.status).toBe('admitted');
    if (run1.status === 'admitted') await run1.restore();
    expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);

    const returnedAtMs = Date.now();

    /* Run 2 enters 10 s later while dev-frontend is cold (measure reports fake 10 GiB available): must re-pause dev-frontend, not dev-backend. */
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
        pm2: fake.pm2,
        now: () => returnedAtMs + 10_000,
      },
    });
    expect(run2.status).toBe('admitted');
    expect(fake.calls).toEqual(['stop:dev-frontend']);
    expect(fake.currentOnline()).toEqual(['dev-backend', 'dev-worker']);
    expect(
      run2Reports.some((line) =>
        line.includes(
          'pausing recently returned stand(s) still warming up (dev-frontend)',
        ),
      ),
    ).toBe(true);
    if (run2.status === 'admitted') await run2.restore();
    expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);

    /* Run 3 enters 45 s after Run 2 returned (past 30 s settle window, still inside 120 s warmup window via history.jsonl): still re-pauses dev-frontend. */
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
        pm2: fake.pm2,
        now: () => run2ReturnedMs + 45_000,
      },
    });
    expect(run3.status).toBe('admitted');
    expect(fake.calls).toEqual(['stop:dev-frontend']);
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
        pm2: fake.pm2,
        now: () => run3ReturnedMs + STAND_WARMUP_MS + 5_000,
      },
    });
    expect(run4.status).toBe('admitted');
    expect(fake.calls).toEqual([]);
    expect(fake.currentOnline()).toEqual(['dev-backend', 'dev-frontend', 'dev-worker']);
    if (run4.status === 'admitted') await run4.restore();
    expect(fake.calls).toEqual([]);
  });
});
