import { describe, expect, test } from 'bun:test';
import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DesktopDevError, isDesktopDevError } from '../src/desktop-dev/errors.ts';
import {
  awaitDesktopDevRestart,
  createRestartGateProbes,
  prepareDesktopDevRestart,
} from '../src/desktop-dev/restart-gate.ts';
import {
  liftRestartSeal,
  placeRestartSeal,
  RESTART_SEAL_TTL_MS,
  readActiveRestartSeals,
} from '../src/desktop-dev/restart-seal.ts';

const tempRoot = temporaryRoots();

describe('restart seals', () => {
  test('places, reads, prunes expired/dead-holder seals, and lifts cleanly', async () => {
    const root = await tempRoot('desktop-dev-seals-');
    const sealDir = path.join(root, 'restart-seals');
    const baseNow = Date.parse('2026-06-15T10:00:00.000Z');

    // Empty/absent seal directory holds zero seals.
    expect(readActiveRestartSeals(absentPath(root, 'no-seals'))).toEqual([]);

    const liveSeal = placeRestartSeal(sealDir, 1001, {
      now: baseNow,
      alive: (pid) => pid === 1001 || pid === 1002,
    });
    expect(liveSeal.holder).toBe(1001);
    expect(Date.parse(liveSeal.until)).toBe(baseNow + RESTART_SEAL_TTL_MS);

    // Expired seal and dead-holder seal are ignored by readActiveRestartSeals and pruned on next place.
    placeRestartSeal(sealDir, 9999, {
      now: baseNow - RESTART_SEAL_TTL_MS - 1_000,
      alive: () => true,
    });
    placeRestartSeal(sealDir, 1002, {
      now: baseNow,
      alive: (pid) => pid === 1001 || pid === 1002,
    });
    const active = readActiveRestartSeals(sealDir, {
      now: baseNow + 1_000,
      alive: (pid) => pid === 1001 || pid === 1002,
    });
    expect(active.map((entry) => entry.holder).sort()).toEqual([1001, 1002]);
    expect((await readdir(sealDir)).sort()).toEqual(['1001.json', '1002.json']);

    liftRestartSeal(sealDir, 1001);
    liftRestartSeal(sealDir, 1001); // idempotent when already absent
    expect(
      readActiveRestartSeals(sealDir, { now: baseNow, alive: () => true }).map(
        (entry) => entry.holder,
      ),
    ).toEqual([1002]);

    // Corrupt seal file fails closed instead of pretending no seal exists.
    await writeFile(path.join(sealDir, '4040.json'), '{"holder": "bad"}');
    expect(() =>
      readActiveRestartSeals(sealDir, { now: baseNow, alive: () => true }),
    ).toThrow('not a valid restart seal');

    expect(isProcessRunning(process.pid)).toBe(true);
    expect(isProcessRunning(2 ** 22 - 11)).toBe(false);
  });

  test('placeRestartSeal preserves concurrent live sibling seals, tolerates corrupt siblings, rejects mismatched holder filenames, and enforces exact modes', async () => {
    const root = await tempRoot('desktop-dev-seals-single-pass-');
    const sealDir = path.join(root, 'nested', 'restart-seals');
    const baseNow = Date.parse('2026-06-15T10:00:00.000Z');

    // Create initial live sibling (2001) and expired sibling (2002), plus a corrupt sibling (2003).
    placeRestartSeal(sealDir, 2001, { now: baseNow, alive: () => true });
    expect((await stat(sealDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(sealDir, '2001.json'))).mode & 0o777).toBe(0o600);
    placeRestartSeal(sealDir, 2002, {
      now: baseNow - RESTART_SEAL_TTL_MS - 5_000,
      alive: () => true,
    });
    await writeFile(path.join(sealDir, '2003.json'), '{"holder":"corrupt"}');

    // While placing holder 2010, simulate a concurrent process writing live seal 2011 during pruning!
    let injectedConcurrent = false;
    const placed = placeRestartSeal(sealDir, 2010, {
      now: baseNow,
      alive: (pid) => {
        if (!injectedConcurrent && pid === 2001) {
          injectedConcurrent = true;
          placeRestartSeal(sealDir, 2011, { now: baseNow, alive: () => true });
        }
        return pid === 2001 || pid === 2010 || pid === 2011;
      },
    });
    expect(placed.holder).toBe(2010);
    const files = (await readdir(sealDir)).sort();
    // Expired 2002.json pruned; live 2001.json, own 2010.json, concurrent 2011.json, and corrupt 2003.json preserved!
    expect(files).toEqual(['2001.json', '2003.json', '2010.json', '2011.json']);
    // readActiveRestartSeals still fails closed on corrupt 2003.json.
    expect(() =>
      readActiveRestartSeals(sealDir, { now: baseNow, alive: () => true }),
    ).toThrow('not a valid restart seal');

    // Mismatched filename vs payload holder fails closed in readActiveRestartSeals.
    const mismatchDir = path.join(root, 'mismatch-seals');
    placeRestartSeal(mismatchDir, 3001, { now: baseNow, alive: () => true });
    await writeFile(
      path.join(mismatchDir, '5050.json'),
      `${JSON.stringify({ holder: 3001, until: new Date(baseNow + 60_000).toISOString() })}\n`,
    );
    expect(() =>
      readActiveRestartSeals(mismatchDir, { now: baseNow, alive: () => true }),
    ).toThrow('filename holder 5050 disagrees with payload holder 3001');
    // Placing another seal in mismatchDir succeeds without stranding own seal.
    expect(
      placeRestartSeal(mismatchDir, 3002, { now: baseNow, alive: () => true }).holder,
    ).toBe(3002);
    expect((await readdir(mismatchDir)).sort()).toEqual([
      '3001.json',
      '3002.json',
      '5050.json',
    ]);
  });
});

describe('restart gate', () => {
  test('orders seal placement before activeWork, lifts seal on active work or probe error', async () => {
    const root = await tempRoot('desktop-dev-gate-');
    const sealDir = path.join(root, 'seals');
    const events: string[] = [];

    // no-app bypasses activeWork and sealing.
    expect(
      await prepareDesktopDevRestart(
        { holder: process.pid },
        createRestartGateProbes({
          sealDirectory: sealDir,
          appRunning: () => false,
          activeWork: () => {
            events.push('unexpected');
            return ['active-item'];
          },
        }),
      ),
    ).toBe('no-app');
    expect(events).toEqual([]);

    // force returns forced without reading activeWork.
    expect(
      await prepareDesktopDevRestart(
        { force: true, holder: process.pid },
        createRestartGateProbes({
          sealDirectory: sealDir,
          appRunning: () => true,
          activeWork: () => ['active-item'],
        }),
      ),
    ).toBe('forced');

    // Active work sees seal already placed, then gate lifts seal and throws DEV_RESTART_WORK_ACTIVE.
    let sealVisibleDuringCheck = false;
    let caught: unknown = null;
    try {
      await prepareDesktopDevRestart(
        { holder: process.pid },
        createRestartGateProbes({
          sealDirectory: sealDir,
          appRunning: () => true,
          activeWork: () => {
            sealVisibleDuringCheck = readActiveRestartSeals(sealDir).some(
              (entry) => entry.holder === process.pid,
            );
            return ['export-job-7'];
          },
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect(sealVisibleDuringCheck).toBe(true);
    expect(isDesktopDevError(caught, 'DEV_RESTART_WORK_ACTIVE')).toBe(true);
    expect(readActiveRestartSeals(sealDir)).toEqual([]);

    // Probe error also lifts the seal before rethrowing.
    await expect(
      prepareDesktopDevRestart(
        { holder: process.pid },
        createRestartGateProbes({
          sealDirectory: sealDir,
          appRunning: () => true,
          activeWork: () => {
            throw new Error('storage unreadable');
          },
        }),
      ),
    ).rejects.toThrow('storage unreadable');
    expect(readActiveRestartSeals(sealDir)).toEqual([]);

    // Seal error after partial placement rolls back via probes.lift before rethrowing.
    const rollbackEvents: string[] = [];
    await expect(
      prepareDesktopDevRestart(
        { holder: 4242 },
        {
          appRunning: () => true,
          activeWork: () => [],
          seal: (holder) => {
            rollbackEvents.push(`seal:${holder}`);
            throw new Error('seal post-write failure');
          },
          lift: (holder) => {
            rollbackEvents.push(`lift:${holder}`);
          },
        },
      ),
    ).rejects.toThrow('seal post-write failure');
    expect(rollbackEvents).toEqual(['seal:4242', 'lift:4242']);

    // Idle with holder places seal and returns 'sealed'; without holder returns 'idle'.
    expect(
      await prepareDesktopDevRestart(
        { holder: process.pid },
        createRestartGateProbes({ sealDirectory: sealDir, appRunning: () => true }),
      ),
    ).toBe('sealed');
    expect(readActiveRestartSeals(sealDir).map((s) => s.holder)).toEqual([process.pid]);
    liftRestartSeal(sealDir, process.pid);

    expect(
      await prepareDesktopDevRestart(
        {},
        createRestartGateProbes({ sealDirectory: sealDir, appRunning: () => true }),
      ),
    ).toBe('idle');
  });

  test('awaitDesktopDevRestart retries strictly on DEV_RESTART_WORK_ACTIVE and rethrows other errors immediately', async () => {
    let clock = 0;
    let attempts = 0;
    const waited: string[] = [];
    const outcome = await awaitDesktopDevRestart(
      {
        holder: 77,
        waitMs: 5_000,
        pollMs: 500,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        onWait: (error) => waited.push(error.code),
      },
      {
        appRunning: () => true,
        activeWork: () => {
          attempts += 1;
          return attempts < 3 ? ['upload-1'] : [];
        },
        seal: () => undefined,
        lift: () => undefined,
      },
    );
    expect(outcome).toBe('sealed');
    expect(attempts).toBe(3);
    expect(waited).toEqual(['DEV_RESTART_WORK_ACTIVE']);

    // Non-gate error is NOT retried even when waitMs remains.
    let errorAttempts = 0;
    await expect(
      awaitDesktopDevRestart(
        {
          holder: 77,
          waitMs: 10_000,
          now: () => 0,
          sleep: async () => undefined,
        },
        {
          appRunning: () => true,
          activeWork: () => {
            errorAttempts += 1;
            throw new DesktopDevError('DEV_NOT_READY', 'unrelated failure');
          },
          seal: () => undefined,
          lift: () => undefined,
        },
      ),
    ).rejects.toThrow('unrelated failure');
    expect(errorAttempts).toBe(1);
  });
});
