import { describe, expect, test } from 'bun:test';
import {
  type DesktopDevLaunchdManager,
  DesktopDevLaunchdManagerSchema,
} from '../src/desktop-dev/contract.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import {
  createDesktopDevManagerDriver,
  createLaunchdManagerDriver,
  launchdServiceTarget,
} from '../src/desktop-dev/manager.ts';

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
            stdout:
              runningPid === null
                ? 'gui/501/com.example.studio.dev = {\n\tstate = waiting\n}\n'
                : `gui/501/com.example.studio.dev = {\n\tstate = running\n\tpid = ${runningPid}\n}\n`,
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
          ? {
              exitCode: 0,
              stdout: 'gui/501/com.example.studio.dev = {\n\tpid = 1\n}\n',
              stderr: '',
            }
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

    // Factory dispatches cleanly to launchd; legacy manager kinds are refused by schema.
    expect(createDesktopDevManagerDriver(launchdManager, { cwd: '/tmp' }).kind).toBe(
      'launchd',
    );
    expect(
      DesktopDevLaunchdManagerSchema.safeParse({
        kind: 'unsupported',
        name: 'example-desktop-dev',
        configFile: '/tmp/ecosystem.config.cjs',
      }).success,
    ).toBe(false);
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

    // Process-group drain longer than 5 s (140 polls = 7 s inside DEV_GROUP_DRAIN_MS + 8 s) succeeds without timing out.
    let longDrainPolls = 0;
    let longBootedOut = false;
    const longDrainDriver = createLaunchdManagerDriver(launchdManager, {
      uid: 501,
      sleep: async () => {},
      runLaunchctl: async (args) => {
        if (args[0] === 'print') {
          if (!longBootedOut) return { exitCode: 0, stdout: 'pid = 200\n', stderr: '' };
          longDrainPolls += 1;
          if (longDrainPolls < 140) {
            return { exitCode: 0, stdout: 'state = exiting\n', stderr: '' };
          }
          return { exitCode: 113, stdout: '', stderr: 'Could not find service' };
        }
        if (args[0] === 'bootout') {
          longBootedOut = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(await longDrainDriver.restart()).toBe('restarted');
    expect(longDrainPolls).toBe(140);
  });
});
