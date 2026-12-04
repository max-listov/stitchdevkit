import { describe, expect, test } from 'bun:test';
import { ambientEnvironmentWith, type CommandEnvironment } from '../../src/index.ts';
import { releaseRunnerProgram } from '../src/runner/release-runner-program.ts';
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
      invocation: ['/workspace/scripts/release/runner.ts'],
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

  test('strips inherited Bun inspector variables when granted run passes ambient environment', async () => {
    let capturedEnv: CommandEnvironment | undefined;
    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'gate',
      args: ['gate'],
      invocation: ['/workspace/scripts/release/runner.ts'],
      action: async () => {},
      deps: {
        env: {
          PATH: '/usr/bin',
          KEEP_ME: 'kept',
          BUN_INSPECT: '1',
          BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale.sock',
          BUN_INSPECT_NOTIFY: 'unix:///tmp/notify.sock',
          BUN_INSPECT_PRELOAD: '/tmp/preload.ts',
        },
        cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'gate'],
        execPath: '/usr/bin/bun',
        held: () => null,
        withPlace: async (input) => {
          const value = await input.granted({
            held: null,
            wrapper: [],
            scope: null,
            memoryMb: null,
            environment: 'ambient',
            signal: new AbortController().signal,
          });
          return { status: 'done', value };
        },
        execute: async (_argv, environment) => {
          capturedEnv = environment;
          return 0;
        },
        report: () => {},
      },
    });
    if (capturedEnv === undefined || capturedEnv === 'ambient')
      throw new Error('expected declared environment');
    expect(capturedEnv.declared[RUNNER_ADMITTED_ENVIRONMENT]).toBe('1');
    expect(capturedEnv.declared.KEEP_ME).toBe('kept');
    expect(capturedEnv.declared.BUN_INSPECT).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT_CONNECT_TO).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT_NOTIFY).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT_PRELOAD).toBeUndefined();
  });

  /*
   * A project that keeps only its declaration has no runner file: the path its runner takes is not on
   * disk, and the declaration only exports. Run again as either, a check would start a module that
   * checks nothing; the program that runs it again is `devkit-release`.
   */
  test('a runner generated from the declaration is run again by devkit-release, not by its path', async () => {
    const program = releaseRunnerProgram({
      project: { candidate: { ttlSeconds: 60, identityFiles: ['bun.lock'] } },
      projectRoot: '/workspace',
      runnerEntrypoint: '/workspace/scripts/release/runner.ts',
      generatedRunner: {
        declaration: '/workspace/scripts/release/declaration.ts',
        program:
          '/workspace/node_modules/stitchdevkit/release/src/runner/release-runner-cli.js',
      },
    });
    expect(program.invocation).toEqual([
      '/workspace/node_modules/stitchdevkit/release/src/runner/release-runner-cli.js',
    ]);
    let argv: readonly string[] = [];
    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'release-check',
      args: ['check'],
      invocation: program.invocation,
      action: async () => {
        throw new Error('ran inline');
      },
      deps: {
        env: {},
        cliArgv: ['/usr/bin/bun', '/workspace/node_modules/.bin/devkit-release', 'check'],
        execPath: '/usr/bin/bun',
        held: () => null,
        withPlace: async (input) => ({
          status: 'done',
          value: await input.granted({
            held: {
              unit: 'u.scope',
              manager: 'system',
              scratchBytes: null,
              cpuPercent: 100,
            },
            wrapper: [],
            scope: { unit: 'u.scope', manager: 'system' },
            memoryMb: 512,
            environment: ambientEnvironmentWith({}),
            signal: new AbortController().signal,
          }),
        }),
        execute: async (command) => {
          argv = command;
          return 0;
        },
        report: () => {},
      },
    });
    expect(argv).toEqual([
      '/usr/bin/bun',
      '/workspace/node_modules/stitchdevkit/release/src/runner/release-runner-cli.js',
      'check',
    ]);
    expect(argv).not.toContain('/workspace/scripts/release/runner.ts');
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
