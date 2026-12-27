import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  assertOfflineProfileHolds,
  OFFLINE_SANDBOX_PROFILE,
  offlineSandboxArgv,
} from '../src/desktop/desktop-offline-smoke.ts';
import { smokeDesktopApplication } from '../src/desktop/desktop-release.ts';
import { runDesktopReleaseCommand } from '../src/desktop/desktop-release-command.ts';
import {
  type DesktopReleaseInput,
  defineDesktopRelease,
} from '../src/desktop/desktop-release-declaration.ts';
import type {
  DesktopReleaseHost,
  DesktopStep,
  DesktopStepResult,
} from '../src/desktop/desktop-release-steps.ts';
import { ReleaseUsageError } from '../src/runner/release-usage-error.ts';
import { answerOfflineSandbox } from './fixtures/offline-sandbox.ts';

const tempRoot = temporaryRoots();
const IDENTITY = 'Developer ID Application: Example Maker (ABCDE12345)';

const RELEASE_DATA: DesktopReleaseInput['release'] = {
  id: 'example-desktop',
  appBundle: 'src-tauri/target/release/bundle/macos/Example.app',
  executable: 'Example',
  app: {
    entitlements: 'src-tauri/entitlements.plist',
    required: ['com.apple.security.cs.allow-jit'],
  },
  nested: [],
  signing: { identity: IDENTITY },
  notarization: { keychainProfile: 'Example' },
  update: {
    platform: 'darwin-aarch64',
    privateKeyFile: 'src-tauri/.updater/updater.key',
    channels: { prod: 'https://api.example.test/api' },
  },
};

function makeRelease(overrides: Partial<DesktopReleaseInput> = {}) {
  return defineDesktopRelease({
    release: RELEASE_DATA,
    build: () => ({ argv: ['bun', 'run', 'tauri', 'build'] }),
    smoke: ({ executablePath, home }) => ({
      argv: ['bun', 'scripts/smoke.ts', executablePath, home],
      environment: { SMOKE_MODE: 'offline' },
      timeoutMs: 90_000,
    }),
    ...overrides,
  });
}

describe('public desktop offline start outside desktop prepare', () => {
  test('offlineSandboxArgv wraps commands under OFFLINE_SANDBOX_PROFILE and rejects empty or invalid argv[0]', () => {
    const input: readonly [string, ...string[]] = ['bun', 'scripts/smoke.ts', '--flag'];
    const wrapped = offlineSandboxArgv(input);
    expect(wrapped).toEqual([
      'sandbox-exec',
      '-p',
      OFFLINE_SANDBOX_PROFILE,
      'bun',
      'scripts/smoke.ts',
      '--flag',
    ]);
    expect(input).toEqual(['bun', 'scripts/smoke.ts', '--flag']);

    const badTuples: Array<[string, ...string[]]> = [[''], ['   '], ['bun\0bad']];
    for (const bad of badTuples) {
      expect(() => offlineSandboxArgv(bad)).toThrow('desktop-release-offline-argv-empty');
    }
    expect(() => Reflect.apply(offlineSandboxArgv, undefined, [[]])).toThrow(
      'desktop-release-offline-argv-empty',
    );
  });

  test('assertOfflineProfileHolds proves outside refusal and loopback access, and refuses non-macOS hosts', async () => {
    await expect(
      assertOfflineProfileHolds({
        platform: 'linux',
        run: async () => {
          throw new Error('should not execute on linux');
        },
      }),
    ).rejects.toThrow(
      'desktop-release-requires-macos: sandbox-exec exists only on macOS',
    );

    const steps: DesktopStep[] = [];
    await assertOfflineProfileHolds({
      platform: 'darwin',
      run: async (step) => {
        steps.push(step);
        const answered = await answerOfflineSandbox(step);
        if (!answered) throw new Error(`unexpected step ${step.name}`);
        return answered;
      },
    });
    expect(steps.map((step) => step.name)).toEqual([
      'offline profile denies the network',
      'offline profile keeps loopback',
    ]);
    expect(steps[0]?.argv).toContain('--verbose');
    expect(steps[1]?.argv).not.toContain('--verbose');

    /* Negative control: exit 7 without Operation not permitted is refused. */
    await expect(
      assertOfflineProfileHolds({
        platform: 'darwin',
        run: async () => ({
          exitCode: 7,
          stdout: '',
          stderr: "curl: (7) Failed to connect: Couldn't connect to server",
        }),
      }),
    ).rejects.toThrow('desktop-release-offline-profile-ineffective');

    /* Negative control: exit 0 on outside probe is refused even if output mentions Operation not permitted. */
    await expect(
      assertOfflineProfileHolds({
        platform: 'darwin',
        run: async () => ({
          exitCode: 0,
          stdout: 'Operation not permitted',
          stderr: '',
        }),
      }),
    ).rejects.toThrow('desktop-release-offline-profile-ineffective');

    /* Negative control: loopback refusal or wrong body marker fails cleanly. */
    for (const badLoopback of [
      { exitCode: 7, stdout: '', stderr: 'Operation not permitted' },
      { exitCode: 0, stdout: 'wrong-marker', stderr: '' },
    ]) {
      await expect(
        assertOfflineProfileHolds({
          platform: 'darwin',
          run: async (step) => {
            if (step.name === 'offline profile denies the network') {
              return {
                exitCode: 7,
                stdout: '',
                stderr: '* Immediate connect fail for 192.0.2.1: Operation not permitted',
              };
            }
            return badLoopback;
          },
        }),
      ).rejects.toThrow('desktop-release-offline-profile-blocks-loopback');
    }
  });

  test('smokeDesktopApplication proves profile, runs smoke offline with isolated 0o700 home, forwards cwd and executable override, writes no receipt, and cleans up scratch', async () => {
    const root = await tempRoot('desktop-offline-smoke-');
    const appPath = path.join(root, 'ExampleVariant.app');
    await mkdir(path.join(appPath, 'Contents/MacOS'), { recursive: true });
    const steps: DesktopStep[] = [];
    let observedHome = '';
    let observedHomeMode = 0;

    const host: DesktopReleaseHost = {
      platform: 'darwin',
      run: async (step): Promise<DesktopStepResult> => {
        steps.push(step);
        if (step.name === 'offline smoke') {
          observedHome = step.environment?.HOME ?? '';
          observedHomeMode = (await stat(observedHome)).mode & 0o777;
          return { exitCode: 0, stdout: 'ready\n', stderr: '' };
        }
        const answered = await answerOfflineSandbox(step);
        if (answered) return answered;
        throw new Error(`unexpected step ${step.name}`);
      },
    };

    const result = await smokeDesktopApplication({
      release: makeRelease(),
      appPath,
      cwd: root,
      executable: 'ExampleVariant',
      host,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(steps.map((step) => step.name)).toEqual([
      'offline profile denies the network',
      'offline profile keeps loopback',
      'offline smoke',
    ]);
    const smokeStep = steps[2];
    expect(smokeStep?.argv.slice(0, 3)).toEqual([
      'sandbox-exec',
      '-p',
      OFFLINE_SANDBOX_PROFILE,
    ]);
    expect(smokeStep?.argv[5]).toBe(path.join(appPath, 'Contents/MacOS/ExampleVariant'));
    expect(smokeStep?.cwd).toBe(root);
    expect(smokeStep?.timeoutMs).toBe(90_000);
    expect(smokeStep?.environment?.HOME).toBe(observedHome);
    expect(smokeStep?.environment?.CFFIXED_USER_HOME).toBe(observedHome);
    expect(smokeStep?.environment?.SMOKE_MODE).toBe('offline');
    expect(observedHome.endsWith('/smoke-home')).toBe(true);
    expect(observedHomeMode).toBe(0o700);
    /* Managed run scratch (both smoke-home and parent devkit-desktop-smoke-*) is cleaned up; no receipt written. */
    await expect(stat(observedHome)).rejects.toThrow();
    await expect(stat(path.dirname(observedHome))).rejects.toThrow();
    expect(await readdir(root)).toEqual(['ExampleVariant.app']);
  });

  test('smokeDesktopApplication supports caller-owned scratch, skipProfileCheck, command.cwd override, cleans up managed scratch on failure, and fails closed on invalid inputs', async () => {
    const root = await tempRoot('desktop-offline-edges-');
    const appPath = path.join(root, 'Example.app');
    await mkdir(path.join(appPath, 'Contents/MacOS'), { recursive: true });
    const regularFile = path.join(root, 'Example.app.tar.gz');
    await writeFile(regularFile, 'archive');
    const callerScratch = path.join(root, 'caller-scratch');
    const customCwd = path.join(root, 'custom-cwd');
    await mkdir(customCwd);

    /* Non-darwin refused before stat(appPath) or sandbox probe, including when skipProfileCheck is true. */
    for (const nonMacCase of [
      { appPath, skipProfileCheck: false },
      { appPath, skipProfileCheck: true },
      { appPath: path.join(root, 'Missing.app'), skipProfileCheck: true },
    ]) {
      await expect(
        smokeDesktopApplication({
          release: makeRelease(),
          appPath: nonMacCase.appPath,
          skipProfileCheck: nonMacCase.skipProfileCheck,
          host: {
            platform: 'linux',
            run: async () => {
              throw new Error('must not run');
            },
          },
        }),
      ).rejects.toThrow(
        'desktop-release-requires-macos: sandbox-exec exists only on macOS',
      );
    }

    /* Blank, missing, or non-directory appPath refused before probing sandbox. */
    let probed = 0;
    const countingHost: DesktopReleaseHost = {
      platform: 'darwin',
      run: async () => {
        probed += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    for (const badApp of ['', '   ', path.join(root, 'Missing.app'), regularFile]) {
      await expect(
        smokeDesktopApplication({
          release: makeRelease(),
          appPath: badApp,
          host: countingHost,
        }),
      ).rejects.toThrow('desktop-release-bundle-missing');
    }
    for (const badScratch of ['   ', 'dir\0bad']) {
      await expect(
        smokeDesktopApplication({
          release: makeRelease(),
          appPath,
          scratch: badScratch,
          host: countingHost,
        }),
      ).rejects.toThrow('desktop-release-scratch-invalid');
    }
    for (const badExe of ['', '   ', '..', '.', 'a/b', 'App\0bad']) {
      await expect(
        smokeDesktopApplication({
          release: makeRelease(),
          appPath,
          executable: badExe,
          host: countingHost,
        }),
      ).rejects.toThrow('desktop-release-executable-invalid');
    }
    expect(probed).toBe(0);

    /* Profile failure stops before smoke runs. */
    const failedProfileSteps: string[] = [];
    await expect(
      smokeDesktopApplication({
        release: makeRelease(),
        appPath,
        host: {
          platform: 'darwin',
          run: async (step) => {
            failedProfileSteps.push(step.name);
            return { exitCode: 7, stdout: '', stderr: "Couldn't connect to server" };
          },
        },
      }),
    ).rejects.toThrow('desktop-release-offline-profile-ineffective');
    expect(failedProfileSteps).toEqual(['offline profile denies the network']);

    /* Caller-owned scratch + skipProfileCheck + command.cwd precedence preserves caller scratch. */
    const steps: DesktopStep[] = [];
    await smokeDesktopApplication({
      release: makeRelease({
        smoke: ({ executablePath }) => ({
          argv: [executablePath, '--smoke'],
          cwd: customCwd,
        }),
      }),
      appPath,
      cwd: root,
      scratch: callerScratch,
      skipProfileCheck: true,
      host: {
        platform: 'darwin',
        run: async (step) => {
          steps.push(step);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    expect(steps.map((s) => s.name)).toEqual(['offline smoke']);
    expect(steps[0]?.cwd).toBe(customCwd);
    expect((await stat(path.join(callerScratch, 'smoke-home'))).isDirectory()).toBe(true);

    /* Reusing occupied smoke-home fails closed. */
    await expect(
      smokeDesktopApplication({
        release: makeRelease(),
        appPath,
        scratch: callerScratch,
        skipProfileCheck: true,
        host: {
          platform: 'darwin',
          run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        },
      }),
    ).rejects.toThrow('desktop-release-smoke-home-occupied');

    /* Managed scratch is removed even when smoke exits non-zero. */
    let failedHome = '';
    await expect(
      smokeDesktopApplication({
        release: makeRelease(),
        appPath,
        skipProfileCheck: true,
        host: {
          platform: 'darwin',
          run: async (step) => {
            failedHome = step.environment?.HOME ?? '';
            return { exitCode: 1, stdout: '', stderr: 'app crashed' };
          },
        },
      }),
    ).rejects.toThrow('desktop-release-step-failed: offline smoke');
    expect(failedHome).not.toBe('');
    await expect(stat(failedHome)).rejects.toThrow();
    await expect(stat(path.dirname(failedHome))).rejects.toThrow();
  });

  test('desktop smoke --app CLI subcommand validates options and runs offline smoke', async () => {
    const root = await tempRoot('desktop-smoke-cli-');
    const appPath = path.join(root, 'Example.app');
    await mkdir(path.join(appPath, 'Contents/MacOS'), { recursive: true });
    const lines: string[] = [];
    const steps: DesktopStep[] = [];
    const host: DesktopReleaseHost = {
      platform: 'darwin',
      run: async (step) => {
        steps.push(step);
        const answered = await answerOfflineSandbox(step);
        if (answered) return answered;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };

    await runDesktopReleaseCommand({
      release: makeRelease(),
      projectRoot: root,
      args: ['smoke', '--app', 'Example.app'],
      host,
      write: (line) => lines.push(line),
    });
    expect(steps.map((s) => s.name)).toEqual([
      'offline profile denies the network',
      'offline profile keeps loopback',
      'offline smoke',
    ]);
    expect(steps[2]?.cwd).toBe(root);
    expect(lines[0]).toMatch(
      new RegExp(
        `^✓ desktop: ${appPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} started offline in \\d+ ms$`,
      ),
    );

    for (const badArgs of [
      ['smoke'],
      ['smoke', '--app', '   '],
      ['smoke', '--app', 'Example.app', '--signed-only'],
      ['smoke', '--app', 'Example.app', 'extra'],
    ]) {
      await expect(
        runDesktopReleaseCommand({
          release: makeRelease(),
          projectRoot: root,
          args: badArgs,
          host,
          write: () => {},
        }),
      ).rejects.toBeInstanceOf(ReleaseUsageError);
    }
  });
});
