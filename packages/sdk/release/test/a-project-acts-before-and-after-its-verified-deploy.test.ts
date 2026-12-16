import { afterEach, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../src/release/result-schema.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

const tempRoot = temporaryRoots();
/** Bun does not reset an exit status assigned `undefined`, so a test that sets one puts back `0`. */
const CLEAN_EXIT_CODE = 0;
afterEach(() => {
  process.exitCode = CLEAN_EXIT_CODE;
});

const releaseInput: BoundManagedApplicationReleaseInput = {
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
};
const managedApplicationRelease = boundManagedApplicationRelease(releaseInput);
const SMALL_WORKER = {
  projectId: 'small-worker',
  deploymentId: 'primary',
  environment: 'production',
};

function deployed(status: 'succeeded' | 'failed'): ReleaseCommandResult {
  const at = '2026-12-02T08:00:00.000Z';
  return ReleaseCommandResultSchema.parse({
    schemaVersion: 4,
    command: 'deploy',
    status,
    sha: 'a'.repeat(40),
    transport: 'direct',
    runId: null,
    startedAt: at,
    finishedAt: at,
    durationMs: 0,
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
    slo: { budget: 'full', limitMs: 1, durationMs: 0, breached: false },
  });
}

/*
 * Products kept a deploy entry of their own only to act around the engine: check binaries the
 * checkout must hold before, publish a CLI or tell a search engine after. The one runner takes
 * both from the declaration.
 */
test('a check before deploy runs with its arguments, and refusing it stops the deploy', async () => {
  const projectRoot = await tempRoot('deploy-hooks-before-');
  const node = await releaseNodeContext(SMALL_WORKER);
  const seen: string[][] = [];
  let deploys = 0;
  await expect(
    runReleaseProjectCommand({
      declaration: {
        managedApplicationRelease,
        beforeDeploy: ({ args }) => {
          seen.push([...args]);
          throw new Error('checkout-binaries-missing: bin/tool');
        },
      },
      projectRoot,
      node,
      args: ['deploy', '--dry-run'],
      deps: {
        deploy: async () => {
          deploys += 1;
          return deployed('succeeded');
        },
      },
    }),
  ).rejects.toThrow('checkout-binaries-missing');
  expect(seen).toEqual([['--dry-run']]);
  expect(deploys).toBe(0);
});

test('the step after deploy runs only after a verified one, and its failure is the exit status', async () => {
  const projectRoot = await tempRoot('deploy-hooks-after-');
  const node = await releaseNodeContext(SMALL_WORKER);
  const after: string[] = [];
  const declaration = {
    managedApplicationRelease,
    afterVerifiedDeploy: async ({ result }: { result: ReleaseCommandResult }) => {
      after.push(result.status);
      throw new Error('cli-publication-failed: channel unreachable');
    },
  };
  await runReleaseProjectCommand({
    declaration,
    projectRoot,
    node,
    args: ['deploy'],
    deps: { deploy: async () => deployed('failed') },
  });
  expect(after).toEqual([]);
  expect(process.exitCode).toBe(CLEAN_EXIT_CODE);

  await runReleaseProjectCommand({
    declaration,
    projectRoot,
    node,
    args: ['deploy'],
    deps: { deploy: async () => deployed('succeeded') },
  });
  expect(after).toEqual(['succeeded']);
  expect(process.exitCode).toBe(1);
});

test('deployObserver declared beside afterVerifiedDeploy is forwarded to deploy and receives terminal results', async () => {
  const projectRoot = await tempRoot('deploy-hooks-observer-');
  const node = await releaseNodeContext(SMALL_WORKER);
  const observed: Array<{ status: string; transition: unknown }> = [];
  const deployObserver = {
    terminal: async (result: ReleaseCommandResult, transition: unknown) => {
      observed.push({ status: result.status, transition });
    },
  };
  await runReleaseProjectCommand({
    declaration: {
      managedApplicationRelease,
      deployObserver,
    },
    projectRoot,
    node,
    args: ['deploy', '--direct'],
    deps: {
      deploy: async (_config, _args, observer) => {
        const result = deployed('succeeded');
        await observer?.terminal?.(result, null, {
          environment: 'production',
          deploymentId: 'primary',
        });
        return result;
      },
    },
  });
  expect(observed).toEqual([{ status: 'succeeded', transition: null }]);

  /* Negative control: when beforeDeploy refuses, deployObserver is never invoked. */
  await expect(
    runReleaseProjectCommand({
      declaration: {
        managedApplicationRelease,
        beforeDeploy: () => {
          throw new Error('precheck-refused');
        },
        deployObserver,
      },
      projectRoot,
      node,
      args: ['deploy'],
      deps: {
        deploy: async (_config, _args, observer) => {
          const result = deployed('failed');
          await observer?.terminal?.(result, null, {
            environment: 'production',
            deploymentId: 'primary',
          });
          return result;
        },
      },
    }),
  ).rejects.toThrow('precheck-refused');
  expect(observed).toHaveLength(1);
});

/*
 * A consumer's fixture drives the real engine on an isolated node: `rehearse`, then the engine's own
 * `deploy --sha … --candidate-digest …`, then `verify`. The runner's `deploy` is the operator's
 * release of HEAD, so the fixture names the engine's command a release run.
 */
test('release-run reaches the engine command a release run executes, and never the operator deploy', async () => {
  const projectRoot = await tempRoot('release-run-');
  const node = await releaseNodeContext(SMALL_WORKER);
  const hooks: string[] = [];
  const engine: string[][] = [];
  const errors: string[] = [];
  const run = (args: string[]) =>
    runReleaseProjectCommand({
      declaration: {
        managedApplicationRelease,
        beforeDeploy: async () => {
          hooks.push('before');
        },
      },
      projectRoot,
      node,
      args,
      writeError: (text) => errors.push(text),
      deps: {
        deploy: async () => {
          throw new Error('the operator deploy ran');
        },
        engine: async (_project, _root, args) => {
          engine.push(args);
        },
      },
    });
  const deploy = [
    'deploy',
    '--sha',
    'a'.repeat(40),
    '--candidate-digest',
    'b'.repeat(64),
  ];
  await run(['release-run', ...deploy]);
  await run(['release-run', 'verify', '--sha', 'a'.repeat(40)]);
  /* A release command is handed the node's apps root to issue a root under; nothing else is. */
  expect(engine).toEqual([
    [...deploy, '--node-runtime-base', node.appsRoot],
    ['verify', '--sha', 'a'.repeat(40), '--node-runtime-base', node.appsRoot],
  ]);
  expect(hooks).toEqual([]);
  expect(process.exitCode).toBe(CLEAN_EXIT_CODE);

  await run(['release-run']);
  expect(engine).toHaveLength(2);
  expect(process.exitCode).toBe(2);
  expect(errors[0]).toStartWith('error: release-run needs an engine command, not ""');
});
