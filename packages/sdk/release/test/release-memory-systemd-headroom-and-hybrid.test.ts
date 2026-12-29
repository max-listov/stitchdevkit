import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createLocalReleaseMemoryReclaimer } from '../src/build/local-memory-pause.ts';
import {
  type NodeMemoryPauseHistoryEntry,
  readPauseHistory,
} from '../src/node/memory/pause-history.ts';
import { admitRunPlaceHeadroom } from '../src/node/memory/run-headroom.ts';
import { prepareHeadroomStands } from '../src/node/memory/stand-headroom.ts';
import {
  pauseStandsForRun,
  RETURN_SETTLE_MS,
  recoverReleaseMemoryPause,
} from '../src/node/memory/stand-pause.ts';
import type { ReleaseMemory } from '../src/node/policy/release-memory-contract.ts';
import { unresolvedLeftDownStands } from '../src/run/node-memory-pauses.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import {
  BUDGET,
  fakeSystemd,
  GIB,
  measuredLocal,
} from './fixtures/release-memory-systemd-fixture.ts';

const tempRoot = temporaryRoots();

describe('release-memory/v1 systemd stand headroom, recovery, and adoption orchestration', () => {
  test('systemd headroom, local reclaimer, recovery, and settling always write standKinds and handle slice drift', async () => {
    const root = await tempRoot('systemd-only-headroom-');
    const systemdPolicy: ReleaseMemory = {
      pauseSystemd: [
        { unit: 'dev-web.service', reason: 'dev web 3 GiB' },
        { unit: 'dev-api.service', reason: 'dev api 1 GiB' },
      ],
      keepSystemd: [{ unit: 'dev-kept.service', reason: 'interactive' }],
      systemdSlice: 'dev-stands.slice',
    };
    await writeNodeSettings(root, {
      'pause-stands': {
        'dev-web.service': 'dev web 3 GiB',
        'dev-api.service': 'dev api 1 GiB',
      },
      'keep-stands': { 'dev-kept.service': 'interactive' },
      'stand-slice': 'dev-stands.slice',
    });
    const recordsDirectory = path.join(root, 'pauses');
    const sys = fakeSystemd({
      online: ['dev-web.service', 'dev-api.service', 'dev-kept.service'],
      held: ['dev-web.service', 'dev-api.service', 'dev-kept.service'],
      sliceUnits: {
        'dev-stands.slice': [
          'dev-web.service',
          'dev-api.service',
          'dev-kept.service',
          'dev-unlisted.service',
        ],
      },
    });
    const outcome = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory,
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: sys.online.has('dev-web.service') ? 5 * GIB : 10 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: { systemd: sys.systemd },
    });
    expect(outcome.status).toBe('admitted');
    expect(sys.calls).toEqual(['systemd:stop:dev-web.service']);
    const recordOnDisk = JSON.parse(
      await readFile(path.join(recordsDirectory, `${process.pid}.json`), 'utf8'),
    );
    expect(recordOnDisk.standKinds).toEqual({ 'dev-web.service': 'systemd' });
    if (outcome.status === 'admitted') await outcome.restore();
    expect(sys.calls).toEqual([
      'systemd:stop:dev-web.service',
      'systemd:start:dev-web.service',
    ]);

    /* Returned systemd stand that enters failed/auto-restart is retried once. */
    const settleSys = fakeSystemd({
      online: [],
      held: ['dev-web.service'],
      fallen: ['dev-web.service'],
    });
    const settleLines: string[] = [];
    const retried = await recoverReleaseMemoryPause({
      records: recordsDirectory,
      systemd: settleSys.systemd,
      report: (line) => settleLines.push(line),
      now: () => Date.now() + RETURN_SETTLE_MS,
    });
    expect(retried).toEqual(['dev-web.service']);
    expect(settleSys.calls).toEqual(['systemd:start:dev-web.service']);
    expect(settleLines.at(-1)).toContain('systemd did not keep them up');

    /* Refusal names online keepSystemd and unlisted slice services. */
    sys.online.add('dev-unlisted.service');
    const refused = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: path.join(root, 'pauses-refuse'),
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({ availableMemoryBytes: 4 * GIB, freeDiskBytes: 20 * GIB }),
      deps: { systemd: sys.systemd, shortage: { outlastMs: 20, everyMs: 5 } },
    });
    expect(refused.status).toBe('refused');
    if (refused.status === 'refused') {
      expect(refused.message).toContain('dev-kept.service');
      expect(refused.message).toContain('dev-unlisted.service');
    }

    /* Local reclaimer pauses and restores systemd stands. */
    const localSys = fakeSystemd({
      online: ['dev-web.service'],
      held: ['dev-web.service'],
    });
    const reclaimer = createLocalReleaseMemoryReclaimer({
      report: () => {},
      deps: {
        policyDirectory: root,
        recordsDirectory: path.join(root, 'pauses-local'),
        readMemory: () => systemdPolicy,
        systemd: localSys.systemd,
        measure: async () =>
          measuredLocal(localSys.online.has('dev-web.service') ? 4 * GIB : 9 * GIB),
      },
    });
    expect(
      await reclaimer.reclaim({
        requiredBytes: 7 * GIB,
        measured: measuredLocal(4 * GIB),
      }),
    ).toBe(true);
    expect(localSys.calls).toEqual(['systemd:stop:dev-web.service']);
    await reclaimer.restore();
    expect(localSys.calls).toEqual([
      'systemd:stop:dev-web.service',
      'systemd:start:dev-web.service',
    ]);
  });

  test('preserves standKinds on narrow, excludes left-systemd from unresolvedLeftDownStands, and adopts matching orphans', async () => {
    const root = await tempRoot('systemd-narrow-adopt-');
    const policy: ReleaseMemory = {
      pauseSystemd: [
        { unit: 'sys-web.service', reason: 'systemd frontend' },
        { unit: 'sys-api.service', reason: 'systemd backend' },
      ],
      keepSystemd: [],
      systemdSlice: null,
    };
    const records = path.join(root, 'pauses');
    const order: string[] = [];
    const sysMock = fakeSystemd({
      online: ['sys-web.service', 'sys-api.service'],
      held: ['sys-web.service', 'sys-api.service'],
    });
    const session = await pauseStandsForRun({
      memory: policy,
      systemd: {
        ...sysMock.systemd,
        stop: async (units) => {
          order.push(...units);
          await sysMock.systemd.stop(units);
        },
      },
      report: () => {},
      records,
      stopWhen: async () => false,
    });
    expect(order).toEqual(['sys-web.service', 'sys-api.service']);
    expect(
      JSON.parse(await readFile(path.join(records, `${process.pid}.json`), 'utf8'))
        .standKinds,
    ).toEqual({ 'sys-web.service': 'systemd', 'sys-api.service': 'systemd' });

    /* Manual start of one unit narrows returned record while keeping standKinds for the remaining unit. */
    sysMock.online.add('sys-api.service');
    await session.restore();
    const narrowedRecord = JSON.parse(
      await readFile(path.join(records, `${process.pid}.json`), 'utf8'),
    );
    expect(narrowedRecord.stands).toEqual(['sys-web.service']);
    expect(narrowedRecord.standKinds).toEqual({ 'sys-web.service': 'systemd' });

    /* Gone systemd stands record left-systemd and are excluded from unresolvedLeftDownStands. */
    const goneRecords = path.join(root, 'pauses-gone');
    const goneSys = fakeSystemd({
      online: ['sys-web.service', 'sys-api.service'],
      held: ['sys-web.service', 'sys-api.service'],
    });
    const goneLines: string[] = [];
    const goneSession = await pauseStandsForRun({
      memory: policy,
      systemd: goneSys.systemd,
      report: (line) => goneLines.push(line),
      records: goneRecords,
    });
    goneSys.held.delete('sys-web.service');
    goneSys.held.delete('sys-api.service');
    await goneSession.restore();
    expect(
      goneLines.some((line) =>
        line.includes('sys-web.service, sys-api.service left systemd while paused'),
      ),
    ).toBe(true);
    const goneHistory = await readPauseHistory(goneRecords);
    expect(goneHistory.map((entry) => entry.detail)).toEqual(['left-systemd']);
    expect(unresolvedLeftDownStands(goneHistory)).toEqual([]);

    /* Positive control: genuine start failure alongside left-systemd is still reported. */
    const genuineFailure: NodeMemoryPauseHistoryEntry = {
      schema: 'release-memory-pause-history/v1',
      pid: 99_111,
      admissionId: null,
      label: 'gate',
      project: 'demo',
      kind: 'gate',
      stands: [{ name: 'broken.service', reason: 'dev' }],
      pausedAt: '2026-12-07T06:00:00.000Z',
      endedAt: '2026-12-07T06:01:00.000Z',
      interrupted: false,
      outcome: 'left-down',
      detail: 'restore-start-failed: systemctl start broken.service exited 1',
    };
    expect(
      unresolvedLeftDownStands([genuineFailure, ...goneHistory]).map((s) => s.name),
    ).toEqual(['broken.service']);

    /* Orphan adoption adopts declared stopped units and recovers retired ones. */
    const adoptRecords = path.join(root, 'pauses-adopt');
    await mkdir(adoptRecords, { recursive: true });
    await writeFile(
      path.join(adoptRecords, '999901.json'),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 999_901,
        process: {
          platform: 'linux',
          bootId: 'dead-boot',
          namespace: 'pid:[1]',
          startId: '1',
        },
        stands: ['sys-web.service', 'sys-api.service', 'retired.service'],
        standKinds: {
          'sys-web.service': 'systemd',
          'sys-api.service': 'systemd',
          'retired.service': 'systemd',
        },
        pausedAt: '2026-12-07T05:00:00.000Z',
      }),
    );
    const adoptSys = fakeSystemd({
      online: [],
      held: ['sys-web.service', 'sys-api.service', 'retired.service'],
    });
    const prepared = await prepareHeadroomStands({
      memory: policy,
      records: adoptRecords,
      systemd: adoptSys.systemd,
      report: () => {},
      owner: async () => 'gone',
    });
    expect(prepared.adopted).toEqual(['sys-web.service', 'sys-api.service']);
    expect(adoptSys.calls).toEqual(['systemd:start:retired.service']);
    await prepared.restoreAdopted();
    expect(adoptSys.calls).toEqual([
      'systemd:start:retired.service',
      'systemd:start:sys-web.service,sys-api.service',
    ]);
  });
});
