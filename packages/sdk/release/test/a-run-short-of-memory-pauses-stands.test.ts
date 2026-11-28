import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { TerminalCommandSignal } from '../../src/terminal-command.ts';
import type { HeldNodeRun } from '../src/node/held-run.ts';
import { admitRunPlaceHeadroom } from '../src/node/memory/run-headroom.ts';
import type { Pm2Control } from '../src/node/memory/stand-pause.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';

const tempRoot = temporaryRoots();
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
      deps: { pm2: fake.pm2 },
    });

    expect(outcome.status).toBe('admitted');
    expect(measures).toBe(2);
    expect(fake.calls).toEqual(['stop:dev-frontend']);
    expect(fake.currentOnline()).toEqual(['dev-worker']);

    const activeSnapshot = await readNodeMemoryPauses({ recordsDirectory });
    expect(activeSnapshot.status).toBe('ok');
    if (activeSnapshot.status === 'ok') {
      expect(activeSnapshot.pauses).toHaveLength(1);
      expect(activeSnapshot.pauses[0]).toMatchObject({
        pid: process.pid,
        stands: ['dev-frontend'],
        returnedAt: null,
        state: 'active',
      });
    }

    if (outcome.status === 'admitted') await outcome.restore();
    expect(fake.calls).toEqual(['stop:dev-frontend', 'start:dev-frontend']);
    expect(fake.currentOnline()).toEqual(['dev-frontend', 'dev-worker']);

    const returnedSnapshot = await readNodeMemoryPauses({ recordsDirectory });
    expect(returnedSnapshot.status).toBe('ok');
    if (returnedSnapshot.status === 'ok') {
      expect(returnedSnapshot.pauses[0]?.state).toBe('returned');
      expect(returnedSnapshot.pauses[0]?.returnedAt).toBeString();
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
              release: async () => {
                await admitted.restore();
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
});
