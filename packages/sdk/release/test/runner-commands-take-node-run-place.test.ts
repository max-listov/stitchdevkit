import { describe, expect, test } from 'bun:test';
import { ambientEnvironmentWith, type CommandEnvironment } from '../../src/index.ts';
import {
  RUNNER_ADMITTED_ENVIRONMENT,
  withRunnerNodeRunPlace,
} from '../src/runner/runner-run-place.ts';

describe('release runner check and gate commands take the shared node run place', () => {
  test('re-executes a direct CLI runner invocation inside the granted scope wrapper with the admitted marker', async () => {
    let ranInline = 0;
    let capturedLabel = '';
    let capturedProject: string | undefined;
    let capturedArgv: readonly string[] = [];
    let capturedEnv: CommandEnvironment | undefined;

    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'release-check',
      args: ['check'],
      runnerEntrypoint: '/workspace/scripts/release/runner.ts',
      action: async () => {
        ranInline += 1;
      },
      deps: {
        env: {},
        cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'check'],
        execPath: '/usr/bin/bun',
        held: () => null,
        withPlace: async (input) => {
          capturedLabel = input.label;
          capturedProject = input.projectId;
          const value = await input.granted({
            held: {
              unit: 'devkit-run-0123456789ab.scope',
              manager: 'system',
              scratchBytes: 64 * 1024 * 1024,
              cpuPercent: 100,
            },
            wrapper: ['systemd-run', '--scope', '--unit=devkit-run-0123456789ab.scope'],
            scope: { unit: 'devkit-run-0123456789ab.scope', manager: 'system' },
            memoryMb: 512,
            environment: ambientEnvironmentWith({ DEVKIT_NODE_RUN: '{}' }),
            signal: new AbortController().signal,
          });
          return { status: 'done', value };
        },
        execute: async (argv, environment) => {
          capturedArgv = argv;
          capturedEnv = environment;
          return 0;
        },
        report: () => {},
      },
    });

    expect(ranInline).toBe(0);
    expect(capturedLabel).toBe('sample-app-release-check');
    expect(capturedProject).toBe('sample-app');
    expect(capturedArgv).toEqual([
      'systemd-run',
      '--scope',
      '--unit=devkit-run-0123456789ab.scope',
      '/usr/bin/bun',
      '/workspace/scripts/release/runner.ts',
      'check',
    ]);
    expect(capturedEnv).toMatchObject({
      declared: {
        DEVKIT_NODE_RUN: '{}',
        [RUNNER_ADMITTED_ENVIRONMENT]: '1',
      },
    });
  });

  test('runs directly without re-queuing when already inside a held run place or already admitted', async () => {
    let ranInline = 0;
    let askedPlace = 0;

    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'gate',
      args: ['gate'],
      action: async () => {
        ranInline += 1;
      },
      deps: {
        env: {},
        cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'gate'],
        held: () => ({
          unit: 'devkit-run-0123456789ab.scope',
          manager: 'system',
          scratchBytes: null,
          cpuPercent: 100,
        }),
        withPlace: async () => {
          askedPlace += 1;
          return { status: 'refused', message: 'should not be called' };
        },
      },
    });

    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'gate',
      args: ['gate'],
      action: async () => {
        ranInline += 1;
      },
      deps: {
        env: { [RUNNER_ADMITTED_ENVIRONMENT]: '1' },
        cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'gate'],
        held: () => null,
        withPlace: async () => {
          askedPlace += 1;
          return { status: 'refused', message: 'should not be called' };
        },
      },
    });

    expect(ranInline).toBe(2);
    expect(askedPlace).toBe(0);
  });

  test('refuses without executing the action when node admission refuses, and leaves in-process library calls direct', async () => {
    let ranInline = 0;
    await expect(
      withRunnerNodeRunPlace({
        projectId: 'sample-app',
        command: 'gate',
        args: ['gate'],
        action: async () => {
          ranInline += 1;
        },
        deps: {
          env: {},
          cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'gate'],
          held: () => null,
          withPlace: async () => ({
            status: 'refused',
            message: 'run-headroom-insufficient: memory short',
          }),
          report: () => {},
        },
      }),
    ).rejects.toThrow('run-headroom-insufficient');
    expect(ranInline).toBe(0);

    /* In-process library / unit-test invocation (Bun.argv does not invoke the runner command). */
    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'gate',
      args: ['gate'],
      action: async () => {
        ranInline += 1;
      },
      deps: {
        env: {},
        cliArgv: ['/usr/bin/bun', 'test', 'gate-order.test.ts'],
        held: () => null,
        withPlace: async () => ({ status: 'refused', message: 'should not be called' }),
      },
    });
    expect(ranInline).toBe(1);
  });
});
