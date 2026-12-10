import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { onlineNonPausableStands } from '../src/node/memory/non-pausable-stands.ts';
import { admitRunPlaceHeadroom } from '../src/node/memory/run-headroom.ts';
import {
  pauseStandsForRun,
  recoverReleaseMemoryPause,
} from '../src/node/memory/stand-pause.ts';
import { StandStateUnreadableError } from '../src/node/memory/stand-state-unreadable.ts';
import {
  createSystemdStandControl,
  type SystemdCommandRunner,
} from '../src/node/memory/systemd-stand-control.ts';
import { ReleaseMemoryFileSchema } from '../src/node/policy/release-memory-contract.ts';
import { BUDGET, cmdOutcome, GIB } from './fixtures/release-memory-systemd-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * A supervisor that cannot be read is not one that runs nothing. `online()` answered `[]` for an
 * unreadable systemd, so a short run said "no declared pausable stand was online to pause" when
 * nobody had looked, and a slice whose services could not be read was left out of the stands
 * that keep memory.
 */

const RUNNING =
  'Id=dev-web.service\nLoadState=loaded\nActiveState=active\nSubState=running\n';

function systemctl(readable: boolean, argvLog: string[][] = []): SystemdCommandRunner {
  return async (args) => {
    argvLog.push([...args]);
    if (args[0] === 'show') return readable ? cmdOutcome(RUNNING) : cmdOutcome('', 1);
    return cmdOutcome('');
  };
}

const memory = ReleaseMemoryFileSchema.parse({
  schema: 'release-memory/v1',
  pauseSystemd: [{ unit: 'dev-web.service', reason: 'dev web server' }],
});

describe('an unreadable supervisor is unknown, not empty', () => {
  test('online() refuses by name when systemd cannot be read, and answers when it can', async () => {
    await expect(
      createSystemdStandControl(systemctl(false)).online(['dev-web.service']),
    ).rejects.toThrow(StandStateUnreadableError);
    await expect(
      createSystemdStandControl(systemctl(false)).online(['dev-web.service']),
    ).rejects.toThrow(
      'stand-state-unreadable: systemd could not be read for dev-web.service',
    );
    expect(
      await createSystemdStandControl(systemctl(true)).online(['dev-web.service']),
    ).toEqual(['dev-web.service']);
  });

  test('pausing for a run refuses instead of finding nothing to pause, and stops nothing', async () => {
    const records = path.join(await tempRoot('unreadable-pause-'), 'pauses');
    await mkdir(records, { recursive: true });
    const argvLog: string[][] = [];
    await expect(
      pauseStandsForRun({
        memory,
        systemd: createSystemdStandControl(systemctl(false, argvLog)),
        report: () => {},
        records,
      }),
    ).rejects.toThrow(StandStateUnreadableError);
    expect(argvLog.filter((args) => args[0] === 'stop')).toEqual([]);

    const paused = await pauseStandsForRun({
      memory,
      systemd: createSystemdStandControl(systemctl(true, argvLog)),
      report: () => {},
      records,
    });
    expect(paused.newlyPaused).toEqual(['dev-web.service']);
    await paused.restore();
  });

  test('a slice whose services cannot be read is refused, not counted as empty', async () => {
    const withSlice = ReleaseMemoryFileSchema.parse({
      ...memory,
      systemdSlice: 'dev-stands.slice',
    });
    const unreadableSlice = {
      ...createSystemdStandControl(systemctl(true)),
      sliceServices: async () => null,
    };
    await expect(onlineNonPausableStands(withSlice, unreadableSlice)).rejects.toThrow(
      'stand-state-unreadable: systemd could not be read for dev-stands.slice',
    );
    expect(
      await onlineNonPausableStands(withSlice, {
        ...unreadableSlice,
        sliceServices: async () => ['dev-web.service'],
      }),
    ).toEqual([]);
    expect(await onlineNonPausableStands(null, unreadableSlice)).toEqual([]);
  });

  test('a run short of memory whose supervisor cannot be read waits in line, named, instead of failing', async () => {
    const root = await tempRoot('unreadable-admission-');
    for (const otherRunsActive of [false, true]) {
      const argvLog: string[][] = [];
      const lines: string[] = [];
      const outcome = await admitRunPlaceHeadroom({
        budget: BUDGET,
        policyDirectory: root,
        recordsDirectory: path.join(root, `pauses-${otherRunsActive}`),
        otherRunsActive,
        report: (line) => lines.push(line),
        measure: async () => ({ availableMemoryBytes: 4 * GIB, freeDiskBytes: 20 * GIB }),
        deps: {
          readMemory: () => memory,
          systemd: createSystemdStandControl(systemctl(false, argvLog)),
        },
      });
      /* Unknown is neither "nothing to pause" nor "waiting will not help": the run asks again. */
      expect(outcome, `other runs: ${otherRunsActive}`).toEqual({
        status: 'busy',
        message: expect.stringContaining(
          'stand-state-unreadable: systemd could not be read for dev-web.service',
        ),
        waitsFor: 'stand-state-unreadable',
      });
      if (outcome.status === 'busy')
        expect(outcome.message).toStartWith('run-headroom-insufficient:');
      expect(argvLog.filter((args) => args[0] === 'stop')).toEqual([]);
    }

    /* Positive control: the same short run with systemd readable pauses the stand and is admitted. */
    const argvLog: string[][] = [];
    let paused = false;
    const admitted = await admitRunPlaceHeadroom({
      budget: BUDGET,
      policyDirectory: root,
      recordsDirectory: path.join(root, 'pauses-readable'),
      otherRunsActive: false,
      report: () => {},
      measure: async () => ({
        availableMemoryBytes: paused ? 10 * GIB : 4 * GIB,
        freeDiskBytes: 20 * GIB,
      }),
      deps: {
        readMemory: () => memory,
        systemd: createSystemdStandControl(async (args) => {
          argvLog.push([...args]);
          if (args[0] === 'stop') paused = true;
          return systemctl(true)(args);
        }),
      },
    });
    expect(admitted.status).toBe('admitted');
    expect(argvLog.filter((args) => args[0] === 'stop')).toHaveLength(1);
    if (admitted.status === 'admitted') await admitted.restore();
  });

  test('a run memory suffices for is admitted though the stands cannot be read; a short one waits, named', async () => {
    /* An orphan pause of a dead run makes admission ask systemd before it measures. */
    const root = await tempRoot('unreadable-orphan-');
    const records = path.join(root, 'pauses');
    await mkdir(records, { recursive: true });
    await writeFile(
      path.join(records, '888804.json'),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 888_804,
        process: {
          platform: 'linux',
          bootId: 'dead-boot',
          namespace: 'pid:[1]',
          startId: '1',
        },
        stands: ['dev-web.service'],
        standKinds: { 'dev-web.service': 'systemd' },
        pausedAt: '2026-12-07T05:00:00.000Z',
      }),
    );
    const admit = (availableGib: number, argvLog: string[][]) =>
      admitRunPlaceHeadroom({
        budget: BUDGET,
        policyDirectory: root,
        recordsDirectory: records,
        otherRunsActive: false,
        report: () => {},
        measure: async () => ({
          availableMemoryBytes: availableGib * GIB,
          freeDiskBytes: 20 * GIB,
        }),
        deps: {
          readMemory: () => memory,
          systemd: createSystemdStandControl(systemctl(false, argvLog)),
        },
      });
    const enoughLog: string[][] = [];
    const enough = await admit(40, enoughLog);
    expect(enough.status).toBe('admitted');
    expect(enoughLog.filter((args) => args[0] !== 'show')).toEqual([]);
    if (enough.status === 'admitted') await enough.restore();

    const shortLog: string[][] = [];
    const short = await admit(4, shortLog);
    if (short.status !== 'busy') throw new Error(`expected a wait, got ${short.status}`);
    expect(short.waitsFor).toBe('stand-state-unreadable');
    expect(short.message).toStartWith('run-headroom-insufficient:');
    expect(short.message).toContain('stand-state-unreadable: systemd could not be read');
    expect(short.message).not.toContain('waits and reads');
    expect(shortLog.filter((args) => args[0] !== 'show')).toEqual([]);
  });

  test('recovery that cannot read systemd says so and starts every paused stand', async () => {
    const records = path.join(await tempRoot('unreadable-recovery-'), 'pauses');
    await mkdir(records, { recursive: true });
    await writeFile(
      path.join(records, '888802.json'),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 888_802,
        process: {
          platform: 'linux',
          bootId: 'dead-boot',
          namespace: 'pid:[1]',
          startId: '1',
        },
        stands: ['dev-web.service'],
        standKinds: { 'dev-web.service': 'systemd' },
        pausedAt: '2026-12-07T05:00:00.000Z',
      }),
    );
    const argvLog: string[][] = [];
    const lines: string[] = [];
    const recovered = await recoverReleaseMemoryPause({
      records,
      systemd: createSystemdStandControl(systemctl(false, argvLog)),
      report: (line) => lines.push(line),
      owner: async () => 'gone',
    });
    expect(recovered).toEqual(['dev-web.service']);
    expect(argvLog).toContainEqual(['start', '--', 'dev-web.service']);
    expect(lines.join('\n')).toContain('stand-state-unreadable');
  });
});
