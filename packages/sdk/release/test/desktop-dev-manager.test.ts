import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createDesktopDevManagerDriver,
  createLaunchdManagerDriver,
  createPm2ManagerDriver,
  type DesktopDevLaunchdManager,
  describePm2Entry,
  explainPm2Failure,
  isDesktopDevError,
  launchdServiceTarget,
  type Pm2CommandRunner,
  type Pm2Entry,
  persistPm2Dump,
  planPm2OwnerRestart,
  pm2DumpDrifts,
  pm2DumpFilePath,
  readPm2Entries,
  restartPm2Owner,
  runPm2Command,
} from '../src/desktop-dev/index.ts';

const tempRoot = temporaryRoots();
const SERVICE_NAME = 'example-desktop-dev';

function pm2Row(
  status: string,
  pid?: number,
  extra: Record<string, unknown> = {},
): Pm2Entry {
  return {
    name: SERVICE_NAME,
    ...(pid === undefined ? {} : { pid }),
    pm2_env: { status, restart_time: 2, ...extra },
  };
}

describe('PM2 manager driver and dump persistence', () => {
  test('persistPm2Dump preserves foreign entries, uses parameterized preservedEnvKeys and backupSuffix, and enforces 0o600', async () => {
    const root = await tempRoot('desktop-dev-pm2-dump-');
    const dumpPath = path.join(root, 'dump.pm2');
    const foreign = [
      { name: 'other-service', status: 'online', env: { API_TOKEN: 'keep-me' } },
      { name: 'companion-dev', status: 'stopped', watch: false },
    ];
    const stale = {
      name: SERVICE_NAME,
      status: 'online',
      SECRET_SESSION: 'must-not-leak',
      env: { SECRET_SESSION: 'must-not-leak' },
    };
    const before = JSON.stringify([foreign[0], stale, foreign[1]]);
    await writeFile(dumpPath, before);

    await persistPm2Dump(
      [
        pm2Row('online', 88, {
          name: SERVICE_NAME,
          autorestart: true,
          watch: false,
          kill_timeout: 25_000,
          treekill: false,
          PATH: '/usr/bin',
          CUSTOM_API_ORIGIN: 'http://127.0.0.1:4100',
          UNRELATED_SECRET: 'never-copied',
        }),
      ],
      {
        dumpFile: dumpPath,
        names: [SERVICE_NAME],
        preservedEnvKeys: ['PATH', 'CUSTOM_API_ORIGIN'],
        backupSuffix: '.example-backup',
      },
    );

    const parsed: unknown = JSON.parse(await readFile(dumpPath, 'utf8'));
    expect(Array.isArray(parsed)).toBe(true);
    if (!Array.isArray(parsed)) return;
    expect(parsed.slice(0, 2)).toEqual(foreign);
    expect(parsed).toHaveLength(3);
    expect(parsed[2]).toMatchObject({
      name: SERVICE_NAME,
      status: 'online',
      kill_timeout: 25_000,
      env: { PATH: '/usr/bin', CUSTOM_API_ORIGIN: 'http://127.0.0.1:4100' },
    });
    expect(JSON.stringify(parsed[2])).not.toContain('UNRELATED_SECRET');
    expect(await readFile(`${dumpPath}.example-backup`, 'utf8')).toBe(before);
    expect((await stat(dumpPath)).mode & 0o777).toBe(0o600);

    expect(await pm2DumpDrifts([pm2Row('online', 88)], dumpPath, SERVICE_NAME)).toBe(
      false,
    );
    expect(await pm2DumpDrifts([pm2Row('stopped')], dumpPath, SERVICE_NAME)).toBe(true);

    // Persisting a stopped entry removes it so resurrect leaves it stopped.
    await persistPm2Dump([pm2Row('stopped')], {
      dumpFile: dumpPath,
      names: [SERVICE_NAME],
    });
    expect(JSON.parse(await readFile(dumpPath, 'utf8'))).toEqual(foreign);
    expect(await pm2DumpDrifts([pm2Row('stopped')], dumpPath, SERVICE_NAME)).toBe(false);
  });

  test('planPm2OwnerRestart, restartPm2Owner race recovery, and real refusal preservation', async () => {
    expect(planPm2OwnerRestart(pm2Row('online', 5))).toBe('restart');
    expect(planPm2OwnerRestart(pm2Row('errored', 0))).toBe('recreate');
    expect(planPm2OwnerRestart(pm2Row('stopped'))).toBe('recreate');
    expect(planPm2OwnerRestart(undefined)).toBe('recreate');

    const makeRunner = (
      fail: (args: readonly string[]) => boolean = () => false,
    ): Pm2CommandRunner & { readonly calls: string[] } => {
      const calls: string[] = [];
      return {
        calls,
        async run(args) {
          calls.push(args.join(' '));
          if (fail(args)) {
            throw new Error(
              explainPm2Failure(args, '[PM2][ERROR] Process 23 not found', '/tmp/pm2'),
            );
          }
          return '';
        },
      };
    };

    // Race: read as online, exits right before restart -> re-reads errored -> deletes and starts.
    const reads: Array<Pm2Entry | undefined> = [
      pm2Row('online', 41),
      pm2Row('errored', 0),
    ];
    const raceRunner = makeRunner((args) => args[0] === 'restart');
    let clock = 0;
    const outcome = await restartPm2Owner({
      name: SERVICE_NAME,
      configFile: '/repo/ecosystem.config.cjs',
      read: async () => reads.shift() ?? pm2Row('errored', 0),
      commands: raceRunner,
      exitWaitMs: 2_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(outcome).toBe('recreated');
    expect(raceRunner.calls).toEqual([
      `restart ${SERVICE_NAME}`,
      `delete ${SERVICE_NAME}`,
      `start /repo/ecosystem.config.cjs --only ${SERVICE_NAME}`,
    ]);

    // Stays online under the same PID -> real refusal propagated with pm2.log hint.
    const stuckRunner = makeRunner((args) => args[0] === 'restart');
    let stuckClock = 0;
    await expect(
      restartPm2Owner({
        name: SERVICE_NAME,
        configFile: '/repo/ecosystem.config.cjs',
        read: async () => pm2Row('online', 41),
        commands: stuckRunner,
        exitWaitMs: 400,
        now: () => stuckClock,
        sleep: async (ms) => {
          stuckClock += ms;
        },
      }),
    ).rejects.toThrow('/tmp/pm2/pm2.log');
  });

  test('readPm2Entries parses past cold PM2 daemon spawn banners and driver handles lifecycle', async () => {
    const root = await tempRoot('desktop-dev-pm2-driver-');
    const dumpPath = path.join(root, 'dump.pm2');
    const calls: string[] = [];
    let currentRows: Pm2Entry[] = [pm2Row('online', 91, { PATH: '/usr/bin' })];

    const runner: Pm2CommandRunner = {
      async run(args) {
        calls.push(args.join(' '));
        if (args[0] === 'jlist') {
          return `[PM2] Spawning PM2 daemon with pm2_home=${root}\n${JSON.stringify(currentRows)}\n`;
        }
        if (args[0] === 'delete') currentRows = [];
        return '';
      },
    };

    const entries = await readPm2Entries([SERVICE_NAME], { cwd: root, run: runner });
    expect(entries).toHaveLength(1);

    const driver = createPm2ManagerDriver(
      {
        kind: 'pm2',
        name: SERVICE_NAME,
        configFile: path.join(root, 'ecosystem.config.cjs'),
      },
      { cwd: root, commands: runner, dumpFile: dumpPath },
    );
    const status = await driver.status();
    expect(status.online).toBe(true);
    expect(status.pid).toBe(91);
    expect(status.summary).toContain('dump differs');

    await driver.persist();
    expect((await driver.status()).summary).not.toContain('dump differs');

    await driver.stop();
    expect(calls).toContain(`delete ${SERVICE_NAME}`);
    expect(pm2DumpFilePath({ PM2_HOME: '/tmp/custom-pm2' })).toBe(
      '/tmp/custom-pm2/dump.pm2',
    );
    expect(describePm2Entry(undefined, true)).toContain('down; dump differs');
    expect(explainPm2Failure(['delete', 'x'], '', '/tmp/h')).toBe(
      'PM2 printed nothing on stderr',
    );

    // Exercise runPm2Command via a fake `pm2` executable on PATH (both success and failure paths).
    const binDir = path.join(root, 'pm2-bin');
    await mkdir(binDir, { recursive: true });
    const fakePm2 = path.join(binDir, 'pm2');
    await writeFile(
      fakePm2,
      [
        '#!/bin/bash',
        'if [[ "$1" == "jlist" ]]; then echo "[]"; exit 0; fi',
        'echo "[PM2][ERROR] Process 9 not found" >&2',
        'exit 1',
      ].join('\n'),
    );
    await chmod(fakePm2, 0o755);
    const shimEnv = {
      ...Bun.env,
      PATH: `${binDir}:${Bun.env.PATH ?? ''}`,
      PM2_HOME: root,
    };
    expect((await runPm2Command(['jlist'], { cwd: root, env: shimEnv })).trim()).toBe(
      '[]',
    );
    let pm2Err: unknown = null;
    try {
      await runPm2Command(['restart', 'missing'], { cwd: root, env: shimEnv });
    } catch (caught) {
      pm2Err = caught;
    }
    expect(isDesktopDevError(pm2Err, 'DEV_MANAGER_COMMAND_FAILED')).toBe(true);
    expect(pm2Err instanceof Error ? pm2Err.message : '').toContain('pm2.log');
  });
});

describe('launchd manager driver', () => {
  test('drives status, restart, stop, and error refusals through launchctl', async () => {
    const launchdManager: DesktopDevLaunchdManager = {
      kind: 'launchd',
      label: 'com.example.studio.dev',
      plistPath: '/Users/example-user/Library/LaunchAgents/com.example.studio.dev.plist',
    };
    expect(launchdServiceTarget(launchdManager, 501)).toEqual({
      domain: 'gui/501',
      service: 'gui/501/com.example.studio.dev',
    });

    const calls: string[] = [];
    let loaded = false;
    let runningPid: number | null = null;
    const driver = createLaunchdManagerDriver(launchdManager, {
      uid: 501,
      runLaunchctl: async (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'print') {
          if (!loaded)
            return { exitCode: 113, stdout: '', stderr: 'Could not find service' };
          return {
            exitCode: 0,
            stdout: runningPid === null ? 'state = waiting\n' : `pid = ${runningPid}\n`,
            stderr: '',
          };
        }
        if (args[0] === 'bootstrap') {
          loaded = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'kickstart') {
          runningPid = 4321;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'bootout') {
          loaded = false;
          runningPid = null;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      },
    });

    expect(await driver.status()).toEqual({
      kind: 'launchd',
      online: false,
      pid: null,
      summary: 'gui/501/com.example.studio.dev unloaded',
      errLogPath: null,
      entryPresent: false,
    });

    expect(await driver.restart()).toBe('recreated');
    expect(await driver.status()).toEqual({
      kind: 'launchd',
      online: true,
      pid: 4321,
      summary: 'gui/501/com.example.studio.dev online (pid 4321)',
      errLogPath: null,
      entryPresent: true,
    });
    expect(await driver.restart()).toBe('restarted');
    await driver.persist();
    await driver.stop();
    expect(calls).toEqual([
      'print gui/501/com.example.studio.dev',
      'print gui/501/com.example.studio.dev',
      'bootstrap gui/501 /Users/example-user/Library/LaunchAgents/com.example.studio.dev.plist',
      'kickstart -k gui/501/com.example.studio.dev',
      'print gui/501/com.example.studio.dev',
      'print gui/501/com.example.studio.dev',
      'bootout gui/501/com.example.studio.dev',
      'print gui/501/com.example.studio.dev',
      'bootstrap gui/501 /Users/example-user/Library/LaunchAgents/com.example.studio.dev.plist',
      'kickstart -k gui/501/com.example.studio.dev',
      'bootout gui/501/com.example.studio.dev',
    ]);

    // Failure on print, bootout, or bootstrap raises typed DEV_MANAGER_COMMAND_FAILED.
    for (const scenario of [
      async () => ({ exitCode: 1, stdout: '', stderr: 'print denied' }),
      async (args: readonly string[]) =>
        args[0] === 'print'
          ? { exitCode: 0, stdout: 'pid = 1\n', stderr: '' }
          : { exitCode: 5, stdout: '', stderr: 'bootout failed' },
      async (args: readonly string[]) =>
        args[0] === 'print'
          ? { exitCode: 113, stdout: '', stderr: '' }
          : { exitCode: 5, stdout: '', stderr: 'Bootstrap failed: 5' },
    ]) {
      const failing = createLaunchdManagerDriver(launchdManager, {
        uid: 501,
        runLaunchctl: scenario,
      });
      let err: unknown = null;
      try {
        await failing.restart();
      } catch (caught) {
        err = caught;
      }
      expect(isDesktopDevError(err, 'DEV_MANAGER_COMMAND_FAILED')).toBe(true);
    }

    // Factory dispatches cleanly to both kinds.
    expect(createDesktopDevManagerDriver(launchdManager, { cwd: '/tmp' }).kind).toBe(
      'launchd',
    );
    expect(
      createDesktopDevManagerDriver(
        { kind: 'pm2', name: SERVICE_NAME, configFile: '/tmp/ecosystem.config.cjs' },
        { cwd: '/tmp' },
      ).kind,
    ).toBe('pm2');
  });

  test('ignores nested coalition/endpoint pid fields and retries launchd bootstrap exit 5 after delayed bootout release', async () => {
    const launchdManager: DesktopDevLaunchdManager = {
      kind: 'launchd',
      label: 'com.example.studio.dev',
      plistPath: '/Users/example-user/Library/LaunchAgents/com.example.studio.dev.plist',
    };

    // Multi-block launchctl print: nested coalition/endpoints pid=9999 must be ignored in favor of job-level pid=4321.
    const nestedThenServiceStdout = [
      'gui/501/com.example.studio.dev = {',
      '\tactive count = 1',
      '\tcoalition = {',
      '\t\tpid = 9999',
      '\t}',
      '\tendpoints = {',
      '\t\t"com.example.xpc" = {',
      '\t\t\tpid = 8888',
      '\t\t}',
      '\t}',
      '\tstate = running',
      '\tpid = 4321',
      '}',
    ].join('\n');
    const nestedOnlyStdout = [
      'gui/501/com.example.studio.dev = {',
      '\tstate = waiting',
      '\tcoalition = {',
      '\t\tpid = 9999',
      '\t}',
      '}',
    ].join('\n');

    let printOutput = nestedThenServiceStdout;
    const statusDriver = createLaunchdManagerDriver(launchdManager, {
      uid: 501,
      runLaunchctl: async () => ({ exitCode: 0, stdout: printOutput, stderr: '' }),
    });
    expect(await statusDriver.status()).toEqual({
      kind: 'launchd',
      online: true,
      pid: 4321,
      summary: 'gui/501/com.example.studio.dev online (pid 4321)',
      errLogPath: null,
      entryPresent: true,
    });
    printOutput = nestedOnlyStdout;
    expect(await statusDriver.status()).toEqual({
      kind: 'launchd',
      online: false,
      pid: null,
      summary: 'gui/501/com.example.studio.dev loaded (not running)',
      errLogPath: null,
      entryPresent: true,
    });

    // Delayed bootout release (2 lingering prints before 113) + single retry on exit 5 transition race.
    const calls: string[] = [];
    const sleeps: number[] = [];
    let postBootoutPrints = 0;
    let bootstrapAttempts = 0;
    let bootedOut = false;
    const retryDriver = createLaunchdManagerDriver(launchdManager, {
      uid: 501,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      runLaunchctl: async (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'print') {
          if (!bootedOut) return { exitCode: 0, stdout: 'pid = 100\n', stderr: '' };
          postBootoutPrints += 1;
          if (postBootoutPrints < 3) {
            return { exitCode: 0, stdout: 'state = exiting\n', stderr: '' };
          }
          return { exitCode: 113, stdout: '', stderr: 'Could not find service' };
        }
        if (args[0] === 'bootout') {
          bootedOut = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'bootstrap') {
          bootstrapAttempts += 1;
          if (bootstrapAttempts === 1) {
            return {
              exitCode: 5,
              stdout: '',
              stderr: 'Bootstrap failed: 5: Input/output error',
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'kickstart') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    expect(await retryDriver.restart()).toBe('restarted');
    expect(postBootoutPrints).toBe(3);
    expect(bootstrapAttempts).toBe(2);
    expect(sleeps).toEqual([50, 50, 100]);
    expect(calls.filter((entry) => entry.startsWith('bootstrap '))).toHaveLength(2);
  });
});
