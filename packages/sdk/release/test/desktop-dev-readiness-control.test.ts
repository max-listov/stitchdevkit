import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import {
  createDesktopDevControl,
  formatDesktopDevStatus,
  formatDevServerProbe,
} from '../src/desktop-dev/control.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import type { DesktopDevManagerDriver } from '../src/desktop-dev/manager.ts';
import {
  type BuildActivityStatus,
  inspectBuildActivity,
  isNativeBuildCommand,
  parseLsofPids,
  readDevOverlayUrl,
  readLogTail,
  waitForDesktopDevReady,
} from '../src/desktop-dev/readiness.ts';
import type { DevServerHttpProbeResult } from '../src/desktop-dev/vite-probe.ts';

const tempRoot = temporaryRoots();

describe('pre-restart PID exclusion & Cargo build/lock detection', () => {
  test('waitForDesktopDevReady never accepts an excluded pre-restart PID and diagnoses it explicitly', async () => {
    let clock = 0;
    const logs: string[] = [];

    // Positive control: only old PID 26950 runs -> times out naming previous PID 26950!
    const failed = await waitForDesktopDevReady(
      {
        appPids: () => [26950],
        url: () => 'http://127.0.0.1:5173',
        probeServer: async () => ({ status: 'answered', httpStatus: 200, elapsedMs: 12 }),
        buildActivity: () => ({ kind: 'idle' }),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        log: (line) => logs.push(line),
      },
      {
        limits: { pollMs: 500, idleMs: 3_000, totalMs: 10_000 },
        excludeAppPids: [26950],
      },
    );
    expect(failed.ready).toBe(false);
    if (!failed.ready) {
      expect(failed.reason).toContain('only previous app pid(s) 26950 are running');
    }

    // Negative control: once fresh PID 30001 appears beside lingering 26950, readiness succeeds with 30001!
    let clock2 = 0;
    const succeeded = await waitForDesktopDevReady(
      {
        appPids: () => (clock2 >= 1_500 ? [26950, 30001] : [26950]),
        url: () => 'http://127.0.0.1:5173',
        probeServer: async () => ({ status: 'answered', httpStatus: 200, elapsedMs: 15 }),
        buildActivity: () => ({ kind: 'idle' }),
        now: () => clock2,
        sleep: async (ms) => {
          clock2 += ms;
        },
        log: () => undefined,
      },
      {
        limits: { pollMs: 500, idleMs: 5_000, totalMs: 10_000 },
        excludeAppPids: [26950],
      },
    );
    expect(succeeded).toEqual({
      ready: true,
      appPid: 30001,
      url: 'http://127.0.0.1:5173',
      elapsedMs: 1_500,
    });
  });

  test('Cargo build and Cargo lock contention extend idle deadline and log explicit lines', async () => {
    let clock = 0;
    const logs: string[] = [];
    const activityAt = (t: number): BuildActivityStatus => {
      if (t < 150_000) {
        return {
          kind: 'cargo-lock',
          holderPids: [8080],
          detail: 'Cargo lock held by pid 8080',
        };
      }
      if (t < 300_000) {
        return { kind: 'building', detail: 'pid 8081: cargo run' };
      }
      return { kind: 'idle' };
    };
    const result = await waitForDesktopDevReady(
      {
        appPids: () => (clock >= 305_000 ? [9001] : []),
        url: () => 'http://127.0.0.1:5173',
        probeServer: async () => ({ status: 'answered', httpStatus: 200, elapsedMs: 10 }),
        buildActivity: () => activityAt(clock),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        log: (line) => logs.push(line),
      },
      { limits: { pollMs: 1_000, idleMs: 90_000, totalMs: 600_000 } },
    );
    expect(result.ready).toBe(true);
    expect(logs.some((line) => line.includes('waiting on Cargo lock'))).toBe(true);
    expect(logs.some((line) => line.includes('native build in progress'))).toBe(true);
  });

  test('inspectBuildActivity detects real held cargoLockFiles via lsof on Linux and returns idle when unheld', async () => {
    const root = await tempRoot('desktop-dev-cargo-lock-');
    const lockFile = path.join(root, '.cargo-lock');
    const groupFile = path.join(root, 'group.json');
    await writeFile(lockFile, 'lock');

    // Negative control: unheld file -> idle.
    expect(
      await inspectBuildActivity({
        groupFile: absentPath(root, 'no-group.json'),
        cargoLockFiles: [lockFile],
      }),
    ).toEqual({ kind: 'idle' });

    // Positive control: child process holds lockFile open -> real lsof reports cargo-lock with holder PID!
    const readyFile = path.join(root, 'held.ready');
    const holder = spawnUnderTest([
      'bash',
      '-c',
      `exec 3<"$1"; touch "$2"; sleep 30`,
      '--',
      lockFile,
      readyFile,
    ]);
    try {
      await until(() => Bun.file(readyFile).exists());
      const status = await inspectBuildActivity({
        groupFile: absentPath(root, 'no-group.json'),
        cargoLockFiles: [lockFile],
      });
      expect(status.kind).toBe('cargo-lock');
      if (status.kind === 'cargo-lock') {
        expect(status.holderPids).toContain(holder.pid);
      }
    } finally {
      await stopProcessGroup(holder);
    }

    // Native build process in owner group takes precedence as 'building'.
    await writeFile(groupFile, JSON.stringify({ owner: 10, pid: 700 }));
    const building = await inspectBuildActivity({
      groupFile,
      listProcesses: async () => [
        { pid: 701, ppid: 700, pgid: 700, command: '/usr/bin/cargo build --bin app' },
      ],
    });
    expect(building.kind).toBe('building');

    expect(
      isNativeBuildCommand('/Users/example-user/.cargo/bin/rustc --crate-name x'),
    ).toBe(true);
    expect(isNativeBuildCommand('bun --bun vite --port 5173')).toBe(false);
    expect(parseLsofPids('p200\np100\np200\n')).toEqual([100, 200]);

    const overlay = path.join(root, 'tauri.dev.json');
    expect(await readDevOverlayUrl(overlay)).toBeNull();
    await writeFile(
      overlay,
      JSON.stringify({ build: { devUrl: 'http://127.0.0.1:6123' } }),
    );
    expect(await readDevOverlayUrl(overlay)).toBe('http://127.0.0.1:6123');

    expect(await readLogTail(absentPath(root, 'missing.log'))).toContain('(no ');
  });
});

describe('createDesktopDevControl lifecycle and 3-state status reporting', () => {
  test('up, restart (filtering previous PIDs), stop, and 3-state status formatting', async () => {
    const root = await tempRoot('desktop-dev-control-');
    const logDir = path.join(root, 'logs');
    const stack = defineDesktopDevStack({
      repositoryRoot: root,
      logDirectory: logDir,
      appDataDirectory: path.join(root, 'data'),
      viteUrl: 'http://127.0.0.1:5173',
      viteCommand: ['bun', 'vite'],
      appCommand: ['bun', 'dev'],
      bundleId: 'com.example.studio.dev',
      binaryName: 'studio',
      productName: 'Studio Dev',
      ownerCommandMatcher: /owner\.ts$/u,
      otherVariants: [{ productName: 'Studio Prod', bundleId: 'com.example.studio' }],
      restartGate: { sealDirectory: path.join(root, 'seals') },
      manager: {
        kind: 'launchd',
        label: 'com.example.studio.dev',
        plistPath: path.join(root, 'com.example.studio.dev.plist'),
      },
      inspectRuntime: (appPid) => `runtime-for-${appPid}`,
      siblingApps: () => ['Companion pid 555'],
    });

    let online = false;
    let currentPids: number[] = [];
    let probe: DevServerHttpProbeResult = { status: 'refused', elapsedMs: 3 };
    let clock = 0;
    let persistedCount = 0;

    const fakeManager: DesktopDevManagerDriver = {
      kind: 'launchd',
      name: 'com.example.studio.dev',
      status: async () => ({
        kind: 'launchd',
        online,
        pid: online ? 100 : null,
        summary: online ? 'gui/501/com.example.studio.dev online (pid 100)' : 'unloaded',
      }),
      restart: async () => {
        const wasOnline = online;
        online = true;
        // Simulate old PID 500 exiting and new PID 600 starting shortly after.
        currentPids = wasOnline ? [600] : [500];
        probe = { status: 'answered', httpStatus: 200, elapsedMs: 120 };
        return wasOnline ? 'restarted' : 'recreated';
      },
      stop: async () => {
        online = false;
        currentPids = [];
        probe = { status: 'refused', elapsedMs: 2 };
      },
      persist: async () => {
        persistedCount += 1;
      },
    };

    const control = createDesktopDevControl(stack, {
      readinessLimits: { pollMs: 100, idleMs: 2_000, totalMs: 5_000 },
      ports: {
        manager: fakeManager,
        appPids: async () => currentPids,
        listBundleApps: async (bundleId) =>
          bundleId === 'com.example.studio'
            ? [
                {
                  pid: 777,
                  executable: '/Applications/Studio Prod.app/Contents/MacOS/Studio Prod',
                },
              ]
            : [],
        probeServer: async () => probe,
        buildActivity: async () => ({ kind: 'idle' }),
        singleInstance: async () => ({
          path: stack.singleInstanceSocketPath,
          exists: true,
          listener: currentPids[0] ?? null,
        }),
        isPidAlive: (pid) => currentPids.includes(pid),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        log: () => undefined,
      },
    });

    // Status before up shows connection refused clearly.
    const downStatus = await control.status();
    expect(downStatus.devServer.probe?.status).toBe('refused');
    expect(formatDesktopDevStatus(downStatus, stack.productName)).toContain(
      'connection refused',
    );

    // up brings stack online (pid 500) and persists dump.
    const up1 = await control.up();
    expect(up1.alreadyUp).toBe(false);
    expect(up1.appPid).toBe(500);
    expect(persistedCount).toBe(1);

    // Second up sees already running and skips restart.
    const up2 = await control.up();
    expect(up2.alreadyUp).toBe(true);
    expect(up2.appPid).toBe(500);

    // restart excludes old PID 500 and waits for new PID 600!
    const restarted = await control.restart();
    expect(restarted.action).toBe('restarted');
    expect(restarted.appPid).toBe(600);

    // Status when online shows answered timing, runtime, and sibling warning.
    const liveStatus = await control.status();
    expect(liveStatus.runtime).toBe('runtime-for-600');
    expect(liveStatus.siblingApps).toEqual(['Studio Prod pid 777', 'Companion pid 555']);
    const formattedLive = formatDesktopDevStatus(liveStatus, stack.productName);
    expect(formattedLive).toContain('answered 200 in 0.1 s');
    expect(formattedLive).toContain('warning:');

    // Format helper distinguishes silent and no-run states as well.
    expect(
      formatDevServerProbe('http://127.0.0.1:5173', {
        status: 'silent',
        elapsedMs: 10_000,
      }),
    ).toContain('silent (10.0 s timeout)');
    expect(formatDevServerProbe(null, null)).toBe('no run yet');

    // stop brings down manager & app.
    const stopped = await control.stop();
    expect(stopped.stopped).toBe(true);

    // Negative control: restart fails with DEV_NOT_READY if only old PID survives!
    online = true;
    currentPids = [888];
    const stuckControl = createDesktopDevControl(stack, {
      readinessLimits: { pollMs: 200, idleMs: 600, totalMs: 1_200 },
      sealWaitMs: 200,
      ports: {
        manager: {
          ...fakeManager,
          restart: async () => 'restarted',
        },
        appPids: async () => [888],
        probeServer: async () => ({ status: 'answered', httpStatus: 200, elapsedMs: 5 }),
        buildActivity: async () => ({ kind: 'idle' }),
        isPidAlive: () => true,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        log: () => undefined,
      },
    });
    let stuckErr: unknown = null;
    try {
      await stuckControl.restart();
    } catch (caught) {
      stuckErr = caught;
    }
    expect(isDesktopDevError(stuckErr, 'DEV_NOT_READY')).toBe(true);

    // Negative control: manager.restart() throwing lifts the restart seal in both restart() and up().
    const sealEvents: string[] = [];
    const throwingControl = createDesktopDevControl(stack, {
      holderPid: 7777,
      ports: {
        manager: {
          ...fakeManager,
          status: async () => ({
            kind: 'launchd',
            online: false,
            pid: null,
            summary: 'unloaded',
          }),
          restart: async () => {
            throw new Error('launchd domain unreachable');
          },
        },
        appPids: async () => [888],
        probeServer: async () => ({ status: 'refused', elapsedMs: 1 }),
        gateProbes: {
          appRunning: () => true,
          activeWork: () => [],
          seal: (holder) => {
            sealEvents.push(`seal:${holder}`);
          },
          lift: (holder) => {
            sealEvents.push(`lift:${holder}`);
          },
        },
        log: () => undefined,
      },
    });
    await expect(throwingControl.restart()).rejects.toThrow('launchd domain unreachable');
    await expect(throwingControl.up()).rejects.toThrow('launchd domain unreachable');
    expect(sealEvents).toEqual(['seal:7777', 'lift:7777', 'seal:7777', 'lift:7777']);

    // When passGate does not place a seal (force: true or no-app), neither success nor failure nor stop lifts a seal.
    const unsealedEvents: string[] = [];
    let unsealedRestartThrows = false;
    let unsealedPids: number[] = [];
    const unsealedControl = createDesktopDevControl(stack, {
      holderPid: 8888,
      readinessLimits: { pollMs: 50, idleMs: 500, totalMs: 1_000 },
      ports: {
        manager: {
          ...fakeManager,
          status: async () => ({
            kind: 'launchd',
            online: false,
            pid: null,
            summary: 'unloaded',
          }),
          restart: async () => {
            if (unsealedRestartThrows) throw new Error('restart failed unsealed');
            unsealedPids = [9100];
            return 'recreated';
          },
          stop: async () => {
            unsealedPids = [];
          },
        },
        appPids: async () => unsealedPids,
        probeServer: async () => ({ status: 'answered', httpStatus: 200, elapsedMs: 5 }),
        buildActivity: async () => ({ kind: 'idle' }),
        gateProbes: {
          appRunning: () => false,
          activeWork: () => [],
          seal: (holder) => {
            unsealedEvents.push(`seal:${holder}`);
          },
          lift: (holder) => {
            unsealedEvents.push(`lift:${holder}`);
          },
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        log: () => undefined,
      },
    });
    await unsealedControl.restart({ force: true });
    unsealedRestartThrows = true;
    await expect(unsealedControl.restart({ force: true })).rejects.toThrow(
      'restart failed unsealed',
    );
    await unsealedControl.stop({ force: true });
    expect(unsealedEvents).toEqual([]);
  });
});
