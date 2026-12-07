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
import {
  BUDGET,
  fakePm2,
  fakeSystemd,
  GIB,
  measuredLocal,
  throwingPm2Control,
  throwingSystemdControl,
} from './fixtures/release-memory-systemd-fixture.ts';

const tempRoot = temporaryRoots();

describe('release-memory/v1 systemd stand headroom, recovery, and hybrid orchestration', () => {
  test('systemd-only headroom, local reclaimer, recovery, and settling never touch PM2, while PM2-only never touches systemd', async () => {
    const root = await tempRoot('systemd-only-headroom-');
    const systemdPolicy: ReleaseMemory = {
      schema: 'release-memory/v1',
      pauseSystemd: [
        { unit: 'dev-web.service', reason: 'dev web 3 GiB' },
        { unit: 'dev-api.service', reason: 'dev api 1 GiB' },
      ],
      keepSystemd: [{ unit: 'dev-kept.service', reason: 'interactive' }],
      systemdSlice: 'dev-stands.slice',
    };
    await writeFile(
      path.join(root, 'release-memory.json'),
      JSON.stringify(systemdPolicy),
    );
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
      deps: { pm2: throwingPm2Control(), systemd: sys.systemd },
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

    /* Returned systemd stand that enters failed/auto-restart is retried once without touching PM2. */
    const settleSys = fakeSystemd({
      online: [],
      held: ['dev-web.service'],
      fallen: ['dev-web.service'],
    });
    const settleLines: string[] = [];
    const retried = await recoverReleaseMemoryPause({
      records: recordsDirectory,
      pm2: throwingPm2Control(),
      systemd: settleSys.systemd,
      report: (line) => settleLines.push(line),
      now: () => Date.now() + RETURN_SETTLE_MS,
    });
    expect(retried).toEqual(['dev-web.service']);
    expect(settleSys.calls).toEqual(['systemd:start:dev-web.service']);
    expect(settleLines.at(-1)).toContain('systemd did not keep them up');

    /* Refusal on systemd-only names online keepSystemd and unlisted slice services without touching PM2. */
    sys.online.add('dev-unlisted.service');
    const refused = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: path.join(root, 'pauses-refuse'),
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({ availableMemoryBytes: 4 * GIB, freeDiskBytes: 20 * GIB }),
      deps: { pm2: throwingPm2Control(), systemd: sys.systemd },
    });
    expect(refused.status).toBe('refused');
    if (refused.status === 'refused') {
      expect(refused.message).toContain('dev-kept.service');
      expect(refused.message).toContain('dev-unlisted.service');
    }

    /* Local reclaimer on systemd-only never touches PM2. */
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
        pm2: throwingPm2Control(),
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

    /* Negative control: PM2-only pause omits standKinds and never calls systemd. */
    const pm2Records = path.join(root, 'pauses-pm2');
    const pm2Mock = fakePm2({ online: ['legacy-web'], held: ['legacy-web'] });
    const pm2Policy: ReleaseMemory = {
      schema: 'release-memory/v1',
      pausePm2: [{ name: 'legacy-web', reason: 'pm2 stand' }],
    };
    const pm2Session = await pauseStandsForRun({
      memory: pm2Policy,
      pm2: pm2Mock.pm2,
      systemd: throwingSystemdControl(),
      report: () => {},
      records: pm2Records,
    });
    const pm2Record = JSON.parse(
      await readFile(path.join(pm2Records, `${process.pid}.json`), 'utf8'),
    );
    expect('standKinds' in pm2Record).toBe(false);
    await pm2Session.restore();
    expect(pm2Mock.calls).toEqual(['pm2:stop:legacy-web', 'pm2:start:legacy-web']);
  });

  test('hybrid mode pauses PM2 before systemd, narrows standKinds, enforces kind-aware orphan adoption, and excludes left-systemd', async () => {
    const root = await tempRoot('hybrid-stands-');
    const hybridPolicy: ReleaseMemory = {
      schema: 'release-memory/v1',
      pausePm2: [{ name: 'pm2-web', reason: 'pm2 frontend' }],
      pauseSystemd: [{ unit: 'sys-api.service', reason: 'systemd backend' }],
    };
    const records = path.join(root, 'pauses');
    const order: string[] = [];
    const pm2Mock = fakePm2({ online: ['pm2-web'], held: ['pm2-web'] });
    const sysMock = fakeSystemd({
      online: ['sys-api.service'],
      held: ['sys-api.service'],
    });
    const session = await pauseStandsForRun({
      memory: hybridPolicy,
      pm2: {
        ...pm2Mock.pm2,
        stop: async (names) => {
          order.push(...names);
          await pm2Mock.pm2.stop(names);
        },
      },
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
    expect(order).toEqual(['pm2-web', 'sys-api.service']);
    expect(
      JSON.parse(await readFile(path.join(records, `${process.pid}.json`), 'utf8'))
        .standKinds,
    ).toEqual({ 'pm2-web': 'pm2', 'sys-api.service': 'systemd' });

    /* Manual start of systemd stand narrows returned record to PM2-only and drops standKinds. */
    sysMock.online.add('sys-api.service');
    await session.restore();
    const narrowedRecord = JSON.parse(
      await readFile(path.join(records, `${process.pid}.json`), 'utf8'),
    );
    expect(narrowedRecord.stands).toEqual(['pm2-web']);
    expect('standKinds' in narrowedRecord).toBe(false);

    /* Hybrid gone stands partition into left-pm2 and left-systemd, both excluded from unresolvedLeftDownStands. */
    const goneRecords = path.join(root, 'pauses-gone');
    const gonePm2 = fakePm2({ online: ['pm2-web'], held: ['pm2-web'] });
    const goneSys = fakeSystemd({
      online: ['sys-api.service'],
      held: ['sys-api.service'],
    });
    const goneLines: string[] = [];
    const goneSession = await pauseStandsForRun({
      memory: hybridPolicy,
      pm2: gonePm2.pm2,
      systemd: goneSys.systemd,
      report: (line) => goneLines.push(line),
      records: goneRecords,
    });
    gonePm2.held.delete('pm2-web');
    goneSys.held.delete('sys-api.service');
    await goneSession.restore();
    expect(goneLines.some((line) => line.includes('pm2-web left PM2 while paused'))).toBe(
      true,
    );
    expect(
      goneLines.some((line) =>
        line.includes('sys-api.service left systemd while paused'),
      ),
    ).toBe(true);
    const goneHistory = await readPauseHistory(goneRecords);
    expect(goneHistory.map((entry) => entry.detail).sort()).toEqual([
      'left-pm2',
      'left-systemd',
    ]);
    expect(unresolvedLeftDownStands(goneHistory)).toEqual([]);
    /* Positive control: genuine start failure alongside left-pm2/left-systemd is still reported. */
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

    /* Orphan adoption requires matching BOTH name AND supervisor kind. */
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
        /* pm2-web (pm2) and sys-api.service (systemd) match; sys-api.service under pm2 would mismatch. */
        stands: ['pm2-web', 'sys-api.service', 'retired.service'],
        standKinds: {
          'pm2-web': 'pm2',
          'sys-api.service': 'systemd',
          'retired.service': 'systemd',
        },
        pausedAt: '2026-12-07T05:00:00.000Z',
      }),
    );
    await writeFile(
      path.join(adoptRecords, '999902.json'),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 999_902,
        process: {
          platform: 'linux',
          bootId: 'dead-boot',
          namespace: 'pid:[1]',
          startId: '2',
        },
        /* Wrong supervisor kind: sys-api.service recorded as pm2 while memory declares pauseSystemd. */
        stands: ['sys-api.service'],
        pausedAt: '2026-12-07T05:01:00.000Z',
      }),
    );
    const adoptPm2 = fakePm2({ online: [], held: ['pm2-web', 'sys-api.service'] });
    const adoptSys = fakeSystemd({
      online: [],
      held: ['sys-api.service', 'retired.service'],
    });
    const prepared = await prepareHeadroomStands({
      memory: hybridPolicy,
      records: adoptRecords,
      pm2: adoptPm2.pm2,
      systemd: adoptSys.systemd,
      report: () => {},
      owner: async () => 'gone',
    });
    expect(prepared.adopted).toEqual(['pm2-web', 'sys-api.service']);
    /* Retired systemd unit recovered via systemd; mismatched PM2 orphan recovered via PM2. */
    expect(adoptSys.calls).toEqual(['systemd:start:retired.service']);
    expect(adoptPm2.calls).toEqual(['pm2:start:sys-api.service']);
    await prepared.restoreAdopted();
    expect(adoptPm2.calls).toEqual(['pm2:start:sys-api.service', 'pm2:start:pm2-web']);
    expect(adoptSys.calls).toEqual([
      'systemd:start:retired.service',
      'systemd:start:sys-api.service',
    ]);
  });
});
