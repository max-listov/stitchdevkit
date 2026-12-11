import { describe, expect, test } from 'bun:test';
import {
  activateRuntimeOwnerLaunchAgent,
  type LaunchdController,
  readRuntimeOwnerLaunchAgent,
} from '../src/host-apps/launchd.ts';

const executable = '/Users/example-user/StitchDevKit/0.114.0/node-read-service';

function launchdPrint(state: 'running' | 'exited'): string {
  return [
    'gui/501/com.stitchdevkit.runtime-owner = {',
    `\tstate = ${state}`,
    `\tprogram = ${executable}`,
    '\tpid = 4242',
    '\tresource coalition = {',
    '\t\tID = 991',
    '\t\ttype = resource',
    '\t\tstate = active',
    '\t}',
    '\tjetsam coalition = {',
    '\t\tstate = active',
    '\t}',
    '}',
  ].join('\n');
}

function controller(initiallyLoaded: boolean) {
  const calls: string[] = [];
  let loaded = initiallyLoaded;
  const manager: LaunchdController = {
    async run(input) {
      calls.push(input.args.join(' '));
      if (input.args[0] === 'bootout') loaded = false;
    },
    async capture(input) {
      calls.push(input.args.join(' '));
      if (input.args[0] === 'bootstrap') {
        loaded = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (!loaded) return { exitCode: 113, stdout: '', stderr: 'service not found' };
      return {
        exitCode: 0,
        stdout: [
          'gui/501/com.stitchdevkit.runtime-owner = {',
          '\tstate = running',
          '\tprogram = /Users/example-user/StitchDevKit/0.112.0/node-read-service',
          '\tpid = 4242',
          '}',
        ].join('\n'),
        stderr: '',
      };
    },
    sleep: async () => {},
  };
  return { manager, calls };
}

describe('runtime owner launchd activation', () => {
  test('current proof reads the exact job without starting or stopping it', async () => {
    const calls: string[] = [];
    const result = await readRuntimeOwnerLaunchAgent({
      uid: 501,
      controller: {
        capture: async (input) => {
          calls.push(input.args.join(' '));
          return { exitCode: 0, stdout: launchdPrint('running'), stderr: '' };
        },
      },
    });
    expect(result).toEqual({
      state: 'running',
      program: executable,
      pid: 4242,
      arguments: [],
    });
    expect(calls).toEqual(['print gui/501/com.stitchdevkit.runtime-owner']);
    await expect(
      readRuntimeOwnerLaunchAgent({
        uid: 501,
        controller: {
          capture: async () => ({ exitCode: 113, stdout: '', stderr: 'not loaded' }),
        },
      }),
    ).rejects.toThrow('read-failed');
  });

  test('reads service state without letting nested coalition state overwrite it', async () => {
    let loaded = false;
    const manager: LaunchdController = {
      async run() {},
      async capture(input) {
        if (input.args[0] === 'bootstrap') {
          loaded = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (!loaded) return { exitCode: 113, stdout: '', stderr: 'service not found' };
        return { exitCode: 0, stdout: launchdPrint('running'), stderr: '' };
      },
      sleep: async () => {},
    };

    const result = await activateRuntimeOwnerLaunchAgent({
      plist: '/Users/example-user/runtime-owner.plist',
      executable,
      generation: '0.114.0',
      uid: 501,
      controller: manager,
    });

    expect(result.executable).toBe(executable);
    expect(result.pid).toBe(4242);
  });

  test('refuses an exited service even when a nested coalition is active', async () => {
    let loaded = false;
    const manager: LaunchdController = {
      async run() {},
      async capture(input) {
        if (input.args[0] === 'bootstrap') {
          loaded = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (!loaded) return { exitCode: 113, stdout: '', stderr: 'service not found' };
        return { exitCode: 0, stdout: launchdPrint('exited'), stderr: '' };
      },
      sleep: async () => {},
    };

    await expect(
      activateRuntimeOwnerLaunchAgent({
        plist: '/Users/example-user/runtime-owner.plist',
        executable,
        generation: '0.114.0',
        uid: 501,
        controller: manager,
      }),
    ).rejects.toThrow('observed state=exited');
  });

  test('bootstraps a missing job and proves its exact generation', async () => {
    const fixture = controller(false);

    const result = await activateRuntimeOwnerLaunchAgent({
      plist:
        '/Users/example-user/Library/LaunchAgents/com.stitchdevkit.runtime-owner.plist',
      executable: '/Users/example-user/StitchDevKit/0.112.0/node-read-service',
      generation: '0.112.0',
      uid: 501,
      controller: fixture.manager,
    });

    expect(result).toEqual({
      status: 'active',
      manager: 'launchd',
      executable: '/Users/example-user/StitchDevKit/0.112.0/node-read-service',
      generation: '0.112.0',
      pid: 4242,
      bootstrap: 'initial',
      bootstrapAttempts: 1,
    });
    expect(fixture.calls).toEqual([
      'print gui/501/com.stitchdevkit.runtime-owner',
      'bootstrap gui/501 /Users/example-user/Library/LaunchAgents/com.stitchdevkit.runtime-owner.plist',
      'kickstart -k gui/501/com.stitchdevkit.runtime-owner',
      'print gui/501/com.stitchdevkit.runtime-owner',
    ]);
  });

  test('replaces an already loaded job before the same bounded activation', async () => {
    const fixture = controller(true);

    await activateRuntimeOwnerLaunchAgent({
      plist:
        '/Users/example-user/Library/LaunchAgents/com.stitchdevkit.runtime-owner.plist',
      executable: '/Users/example-user/StitchDevKit/0.112.0/node-read-service',
      generation: '0.112.0',
      uid: 501,
      controller: fixture.manager,
    });

    expect(fixture.calls).toContain('bootout gui/501/com.stitchdevkit.runtime-owner');
  });

  test('converges through twenty clean-install and upgrade transactions', async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const fixture = controller(attempt % 2 === 1);
      const result = await activateRuntimeOwnerLaunchAgent({
        plist: '/Users/example-user/runtime-owner.plist',
        executable: '/Users/example-user/StitchDevKit/0.112.0/node-read-service',
        generation: '0.112.0',
        uid: 501,
        controller: fixture.manager,
      });
      expect(result).toMatchObject({
        status: 'active',
        executable: '/Users/example-user/StitchDevKit/0.112.0/node-read-service',
        generation: '0.112.0',
      });
    }
  });

  test('retries only a proven bootout/bootstrap transition race', async () => {
    const calls: string[] = [];
    let loaded = true;
    let bootstrapAttempts = 0;
    const manager: LaunchdController = {
      async run(input) {
        calls.push(input.args.join(' '));
        if (input.args[0] === 'bootout') loaded = false;
      },
      async capture(input) {
        calls.push(input.args.join(' '));
        if (input.args[0] === 'bootstrap') {
          bootstrapAttempts += 1;
          if (bootstrapAttempts === 1)
            return {
              exitCode: 5,
              stdout: '',
              stderr: 'Bootstrap failed: 5: Input/output error',
            };
          loaded = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (!loaded) return { exitCode: 113, stdout: '', stderr: 'service not found' };
        return {
          exitCode: 0,
          stdout:
            'gui/501/com.stitchdevkit.runtime-owner = {\n\tstate = running\n\tprogram = /Users/example-user/StitchDevKit/0.113.0/node-read-service\n\tpid = 4242\n}\n',
          stderr: '',
        };
      },
      sleep: async () => {},
    };

    const result = await activateRuntimeOwnerLaunchAgent({
      plist: '/Users/example-user/runtime-owner.plist',
      executable: '/Users/example-user/StitchDevKit/0.113.0/node-read-service',
      generation: '0.113.0',
      uid: 501,
      controller: manager,
    });

    expect(result.bootstrap).toBe('retried-transition-race');
    expect(result.bootstrapAttempts).toBe(2);
    expect(calls.filter((call) => call.startsWith('bootstrap '))).toHaveLength(2);
  });

  test('does not retry an unexplained bootstrap failure', async () => {
    let attempts = 0;
    const manager: LaunchdController = {
      async run() {},
      async capture(input) {
        if (input.args[0] === 'print')
          return { exitCode: 113, stdout: '', stderr: 'service not found' };
        attempts += 1;
        return { exitCode: 5, stdout: '', stderr: 'Bootstrap failed: 5' };
      },
      sleep: async () => {},
    };

    await expect(
      activateRuntimeOwnerLaunchAgent({
        plist: '/Users/example-user/runtime-owner.plist',
        executable: '/Users/example-user/StitchDevKit/0.113.0/node-read-service',
        generation: '0.113.0',
        uid: 501,
        controller: manager,
      }),
    ).rejects.toThrow('attempts=1');
    expect(attempts).toBe(1);
  });

  test('refuses a running job whose program is not the installed generation', async () => {
    const calls: string[] = [];
    const manager: LaunchdController = {
      async run(input) {
        calls.push(input.args.join(' '));
      },
      async capture(input) {
        calls.push(input.args.join(' '));
        return {
          exitCode: 0,
          stdout: 'state = running\nprogram = /old/node-read-service\npid = 41\n',
          stderr: '',
        };
      },
      sleep: async () => {},
    };

    await expect(
      activateRuntimeOwnerLaunchAgent({
        plist: '/Users/example-user/runtime-owner.plist',
        executable: '/Users/example-user/StitchDevKit/0.112.0/node-read-service',
        generation: '0.112.0',
        uid: 501,
        controller: manager,
      }),
    ).rejects.toThrow('runtime-owner-launchd-activation-failed');
  });

  test('proves wrapped bundle launcher activation by matching launcher program and target argument', async () => {
    const bundleExecutable =
      '/Users/example-user/Applications/StitchDevKit.app/Contents/MacOS/stitchdevkit-launcher';
    const targetExecutable = '/Users/example-user/StitchDevKit/0.286.0/node-read-service';
    let loaded = false;
    const manager: LaunchdController = {
      async run() {},
      async capture(input) {
        if (input.args[0] === 'bootstrap') {
          loaded = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (!loaded) return { exitCode: 113, stdout: '', stderr: 'service not found' };
        return {
          exitCode: 0,
          stdout: [
            'gui/501/com.stitchdevkit.runtime-owner = {',
            '\tstate = running',
            `\tprogram = ${bundleExecutable}`,
            '\targuments = {',
            `\t\t${bundleExecutable}`,
            `\t\t${targetExecutable}`,
            '\t}',
            '\tpid = 7777',
            '}',
          ].join('\n'),
          stderr: '',
        };
      },
      sleep: async () => {},
    };

    const active = await activateRuntimeOwnerLaunchAgent({
      plist: '/Users/example-user/runtime-owner.plist',
      executable: targetExecutable,
      bundleExecutable,
      generation: '0.286.0',
      uid: 501,
      controller: manager,
    });
    expect(active).toEqual({
      status: 'active',
      manager: 'launchd',
      executable: targetExecutable,
      bundleExecutable,
      generation: '0.286.0',
      pid: 7777,
      bootstrap: 'initial',
      bootstrapAttempts: 1,
    });

    await expect(
      activateRuntimeOwnerLaunchAgent({
        plist: '/Users/example-user/runtime-owner.plist',
        executable: '/Users/example-user/StitchDevKit/0.287.0/node-read-service',
        bundleExecutable,
        generation: '0.287.0',
        uid: 501,
        controller: manager,
      }),
    ).rejects.toThrow('runtime-owner-launchd-activation-failed');
  });
});
