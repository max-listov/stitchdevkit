import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ambientEnvironmentWith, type CommandEnvironment } from '../../src/command.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../src/release/result-schema.ts';
import { deployNeedsNodeRunPlace } from '../src/runner/deploy-run-place.ts';
import { releaseRunnerProgram } from '../src/runner/release-runner-program.ts';
import {
  RUNNER_ADMITTED_ENVIRONMENT,
  withRunnerNodeRunPlace,
} from '../src/runner/runner-run-place.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

const tempRoot = temporaryRoots();

describe('release runner check and gate commands take the shared node run place', () => {
  test('re-executes a direct CLI runner invocation inside the granted scope wrapper with the admitted marker', async () => {
    let ranInline = 0;
    let capturedLabel = '';
    let capturedProject: string | undefined;
    let capturedPlaceArgv: readonly string[] | undefined;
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
          capturedPlaceArgv = input.argv;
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
    expect(capturedPlaceArgv).toEqual(['devkit', 'release-check']);
    expect(capturedArgv).toEqual([
      'systemd-run',
      '--scope',
      '--unit=devkit-run-0123456789ab.scope',
      '/usr/bin/bun',
      '--no-env-file',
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
          STITCHKIT_STEPS: '/tmp/steps.jsonl',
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
    /* The first process has the step of this command open. */
    expect(capturedEnv.declared.STITCHKIT_STEPS).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT_CONNECT_TO).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT_NOTIFY).toBeUndefined();
    expect(capturedEnv.declared.BUN_INSPECT_PRELOAD).toBeUndefined();
  });

  /*
   * A project that keeps only its declaration has no runner file: the path its runner takes is not on
   * disk, and the declaration only exports. Run again as either, a check would start a module that
   * checks nothing; the program that runs it again is `devkit release`.
   */
  test('a runner generated from the declaration is run again by devkit release, not by its path', async () => {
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
      '--no-env-file',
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

  /*
   * `devkit release gate` reaches the runner as `gate`: the CLI takes `release` off. A runner that
   * looked for its command first in the process's words ran the gate beside the node's one place.
   */
  test('devkit release gate waits for the place and is run again with the words the CLI took off', async () => {
    const cli = '/workspace/node_modules/stitchdevkit/release/src/cli/index.js';
    const run = async (invocation: readonly string[]) => {
      let argv: readonly string[] = [];
      let admitted = 0;
      await withRunnerNodeRunPlace({
        projectId: 'sample-app',
        command: 'gate',
        args: ['gate', '--exclude-gates', '["cli-publication"]'],
        invocation,
        action: async () => {
          throw new Error('ran beside the place');
        },
        deps: {
          env: {},
          cliArgv: [
            '/usr/bin/bun',
            cli,
            'release',
            'gate',
            '--exclude-gates',
            '["cli-publication"]',
            '-e',
            'production',
          ],
          execPath: '/usr/bin/bun',
          held: () => null,
          withPlace: async (input) => {
            admitted += 1;
            return {
              status: 'done',
              value: await input.granted({
                held: null,
                wrapper: [],
                scope: null,
                memoryMb: null,
                environment: ambientEnvironmentWith({}),
                signal: new AbortController().signal,
              }),
            };
          },
          execute: async (command) => {
            argv = command;
            return 0;
          },
          report: () => {},
        },
      });
      return { argv, admitted };
    };
    expect(await run([cli])).toEqual({
      admitted: 1,
      argv: [
        '/usr/bin/bun',
        '--no-env-file',
        cli,
        'release',
        'gate',
        '--exclude-gates',
        '["cli-publication"]',
        '-e',
        'production',
      ],
    });
    /* Another program never took `release` off, so it is not told it. */
    expect((await run(['/workspace/scripts/release/runner.ts'])).argv).toEqual([
      '/usr/bin/bun',
      '--no-env-file',
      '/workspace/scripts/release/runner.ts',
      'gate',
      '--exclude-gates',
      '["cli-publication"]',
      '-e',
      'production',
    ]);
  });

  test('a command word after another word than release is not a CLI invocation of the runner', async () => {
    let ranInline = 0;
    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'gate',
      args: ['gate'],
      action: async () => {
        ranInline += 1;
      },
      deps: {
        env: {},
        cliArgv: ['/usr/bin/bun', '/workspace/tool.ts', 'releases', 'gate'],
        held: () => null,
        withPlace: async () => ({ status: 'refused', message: 'should not be called' }),
      },
    });
    expect(ranInline).toBe(1);
  });

  test('classifies direct/local forward deploys for node run admission while keeping lightweight deploy operations outside the queue', () => {
    expect(deployNeedsNodeRunPlace([])).toBe(true);
    expect(deployNeedsNodeRunPlace(['--direct'])).toBe(true);
    expect(deployNeedsNodeRunPlace(['--local'])).toBe(true);
    expect(deployNeedsNodeRunPlace(['--component', 'api'])).toBe(true);
    expect(deployNeedsNodeRunPlace(['--force-full'])).toBe(true);
    expect(deployNeedsNodeRunPlace(['--dirty'])).toBe(true);
    expect(deployNeedsNodeRunPlace(['--direct'], 'actions')).toBe(true);
    expect(deployNeedsNodeRunPlace(['--local'], 'actions')).toBe(true);

    for (const lightweight of [
      ['verify'],
      ['gc'],
      ['cancel', '--sha', 'a'.repeat(40)],
      ['result', '--sha', 'a'.repeat(40)],
      ['plan'],
      ['prewarm'],
      ['prepare'],
      ['mirror-sync'],
      ['deployment-install', '--help'],
      ['recover-deployment-reservations'],
      ['recover-database-maintenance'],
      ['--help'],
      ['-h'],
      ['--rollback', 'a'.repeat(40)],
      ['--repair-history'],
      ['--reanchor-equivalent-history', `${'a'.repeat(40)}:${'b'.repeat(40)}`],
      ['--actions'],
      ['--dispatched'],
    ]) {
      expect(deployNeedsNodeRunPlace(lightweight)).toBe(false);
    }
    expect(deployNeedsNodeRunPlace([], 'actions')).toBe(false);
    expect(deployNeedsNodeRunPlace(['--component', 'api'], 'actions')).toBe(false);
  });

  test('direct CLI deploy waits for a busy slot, takes kind release and preserves SSH_AUTH_SOCK', async () => {
    let releaseSlot!: () => void;
    const slotHeld = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    let enteredQueue = false;
    let startedChild = false;
    let capturedLabel = '';
    let capturedKind: string | undefined;
    let capturedPlaceArgv: readonly string[] | undefined;
    let capturedArgv: readonly string[] = [];
    let capturedEnv: CommandEnvironment | undefined;

    const pendingDeploy = withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'deploy',
      args: ['deploy', '--component', 'backend'],
      invocation: ['/workspace/scripts/release/runner.ts'],
      action: async () => {
        throw new Error('direct CLI deploy must re-execute inside the admitted slot');
      },
      deps: {
        env: {
          PATH: '/usr/bin',
          SSH_AUTH_SOCK: '/tmp/ssh-agent-123/agent.sock',
          BUN_INSPECT: '1',
        },
        cliArgv: [
          '/usr/bin/bun',
          '/workspace/scripts/release/runner.ts',
          'deploy',
          '--component',
          'backend',
        ],
        execPath: '/usr/bin/bun',
        held: () => null,
        withPlace: async (input) => {
          capturedLabel = input.label;
          capturedKind = input.kind;
          capturedPlaceArgv = input.argv;
          enteredQueue = true;
          await slotHeld;
          const value = await input.granted({
            held: {
              unit: 'devkit-run-deploy-01.scope',
              manager: 'system',
              scratchBytes: 64 * 1024 * 1024,
              cpuPercent: 100,
            },
            wrapper: ['systemd-run', '--scope', '--unit=devkit-run-deploy-01.scope'],
            scope: { unit: 'devkit-run-deploy-01.scope', manager: 'system' },
            memoryMb: 4096,
            environment: ambientEnvironmentWith({
              SSH_AUTH_SOCK: '/tmp/ssh-agent-123/agent.sock',
              DEVKIT_NODE_RUN: '{"unit":"devkit-run-deploy-01.scope"}',
            }),
            signal: new AbortController().signal,
          });
          return { status: 'done', value };
        },
        execute: async (argv, environment) => {
          startedChild = true;
          capturedArgv = argv;
          capturedEnv = environment;
          return 0;
        },
        report: () => {},
      },
    });

    await Promise.resolve();
    expect(enteredQueue).toBe(true);
    expect(startedChild).toBe(false);

    releaseSlot();
    await pendingDeploy;

    expect(startedChild).toBe(true);
    expect(capturedLabel).toBe('sample-app-deploy');
    expect(capturedKind).toBe('release');
    expect(capturedPlaceArgv).toEqual(['devkit', 'deploy', '--component', 'backend']);
    expect(capturedArgv).toEqual([
      'systemd-run',
      '--scope',
      '--unit=devkit-run-deploy-01.scope',
      '/usr/bin/bun',
      '--no-env-file',
      '/workspace/scripts/release/runner.ts',
      'deploy',
      '--component',
      'backend',
    ]);
    if (capturedEnv === undefined || capturedEnv === 'ambient')
      throw new Error('expected declared environment');
    expect(capturedEnv.declared[RUNNER_ADMITTED_ENVIRONMENT]).toBe('1');
    expect(capturedEnv.declared.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent-123/agent.sock');
  });

  test('deploy preserves unmanaged execution and skips re-queuing on re-entry', async () => {
    let inlineRuns = 0;
    let askedPlace = 0;

    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'deploy',
      args: ['deploy'],
      action: async () => {
        inlineRuns += 1;
      },
      deps: {
        env: { SSH_AUTH_SOCK: '/tmp/ssh-unmanaged.sock' },
        cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'deploy'],
        held: () => null,
        withPlace: async (input) => {
          askedPlace += 1;
          const value = await input.unmanaged({
            environment: 'ambient',
          });
          return { status: 'done', value };
        },
        report: () => {},
      },
    });
    expect(askedPlace).toBe(1);
    expect(inlineRuns).toBe(1);

    await withRunnerNodeRunPlace({
      projectId: 'sample-app',
      command: 'deploy',
      args: ['deploy'],
      action: async () => {
        inlineRuns += 1;
      },
      deps: {
        env: { [RUNNER_ADMITTED_ENVIRONMENT]: '1' },
        cliArgv: ['/usr/bin/bun', '/workspace/scripts/release/runner.ts', 'deploy'],
        held: () => null,
        withPlace: async () => {
          askedPlace += 1;
          return { status: 'refused', message: 'should not re-queue' };
        },
      },
    });
    expect(askedPlace).toBe(1);
    expect(inlineRuns).toBe(2);
  });

  test('runReleaseProjectCommand routes forward deploy through node run admission and keeps hooks and lightweight commands intact', async () => {
    const projectRoot = await tempRoot('runner-deploy-place-');
    const node = await releaseNodeContext({
      projectId: 'small-worker',
      deploymentId: 'primary',
      environment: 'production',
    });
    const managedApplicationRelease = boundManagedApplicationRelease({
      application: {
        id: 'small-worker',
        entrypoint: 'dist/index.js',
        inputs: ['src/**', 'package.json', 'bun.lock'],
        outputs: ['dist'],
        scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
        resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
        runtime: {
          runtimeRoot: '/srv/small-worker',
          environmentFile: '/etc/small-worker/env',
          unit: 'small-worker.service',
          launcher: '/usr/local/bin/bun',
          user: 'worker',
          group: 'worker',
          probe: { kind: 'application-state', timeoutMs: 30_000 },
        },
        resourceBudget: { memoryMb: 200, cpuPercent: 100 },
        stateExporter: 'stitchkit-application-snapshot/v1',
      },
      project: {
        productRelease: {
          unit: {
            shippingPaths: ['bun.lock', 'package.json', 'scripts', 'src'],
            versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          },
        },
        branch: 'main',
        sshHost: 'release-host',
        stateDirectories: ['data', 'logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
      },
    });
    const succeededResult: ReleaseCommandResult = ReleaseCommandResultSchema.parse({
      schemaVersion: 4,
      command: 'deploy',
      status: 'succeeded',
      sha: 'a'.repeat(40),
      transport: 'direct',
      runId: null,
      startedAt: '2026-12-05T00:00:00.000Z',
      finishedAt: '2026-12-05T00:00:01.000Z',
      durationMs: 1000,
      orchestration: [],
      unattributedOrchestration: [],
      stages: [],
      cleanup: null,
      freshVerification: null,
      verificationOperations: [],
      activationOperations: [],
      plan: null,
      candidate: null,
      processActions: {},
      processDecisions: {},
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      publication: null,
      probes: {},
      reportPaths: [],
      failure: null,
      slo: { budget: 'full', limitMs: 1000, durationMs: 1000, breached: false },
    });

    const events: string[] = [];
    const admittedCalls: Array<{
      projectId: string;
      command: string;
      args: readonly string[];
    }> = [];

    await runReleaseProjectCommand({
      declaration: {
        managedApplicationRelease,
        beforeDeploy: async ({ args }) => {
          events.push(`before:${args.join(' ')}`);
        },
        afterVerifiedDeploy: async ({ result }) => {
          events.push(`after:${result.status}`);
        },
      },
      projectRoot,
      node: node,
      args: ['deploy', '--component', 'small-worker'],
      deps: {
        runPlace: async (input) => {
          admittedCalls.push({
            projectId: input.projectId,
            command: input.command,
            args: input.args,
          });
          events.push('place:enter');
          await input.action();
          events.push('place:leave');
        },
        deploy: async (_config, args) => {
          events.push(`deploy:${args.join(' ')}`);
          return succeededResult;
        },
      },
    });

    expect(admittedCalls).toEqual([
      {
        projectId: 'small-worker',
        command: 'deploy',
        args: ['deploy', '--component', 'small-worker'],
      },
    ]);
    expect(events).toEqual([
      'place:enter',
      'before:--component small-worker',
      'deploy:--component small-worker',
      'after:succeeded',
      'place:leave',
    ]);

    events.length = 0;
    admittedCalls.length = 0;
    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease },
      projectRoot,
      node: node,
      args: ['deploy', 'verify'],
      deps: {
        runPlace: async () => {
          admittedCalls.push({ projectId: 'unexpected', command: 'deploy', args: [] });
        },
        deploy: async (_config, args) => {
          events.push(`deploy:${args.join(' ')}`);
          return null;
        },
      },
    });
    expect(admittedCalls).toEqual([]);
    expect(events).toEqual(['deploy:verify']);

    events.length = 0;
    await expect(
      runReleaseProjectCommand({
        declaration: {
          managedApplicationRelease,
          beforeDeploy: () => {
            events.push('before:should-not-run');
          },
        },
        projectRoot,
        node: node,
        args: ['deploy'],
        deps: {
          runPlace: async () => {
            throw new Error('run-headroom-insufficient: refused');
          },
          deploy: async () => {
            events.push('deploy:should-not-run');
            return null;
          },
        },
      }),
    ).rejects.toThrow('run-headroom-insufficient');
    expect(events).toEqual([]);
  });
});
