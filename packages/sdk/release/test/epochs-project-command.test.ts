import { afterEach, describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { EpochsDeclarationSchema } from '../src/epochs/declaration-contract.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { releaseCommandHalf } from '../src/release/project-command-half.ts';
import { createEpochProject } from './epochs-project-fixture.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

type EpochsDeclaration = z.infer<typeof EpochsDeclarationSchema>;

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

const epochs: EpochsDeclaration = {
  extraLogs: [
    {
      id: 'web-access',
      kind: 'nginx-access',
      path: '/srv/small-worker/state/logs/web-access.log',
    },
  ],
  probe: 'scripts/epoch-probe.ts',
};

/** Bun does not reset an exit status assigned `undefined`, so a test that sets one puts back `0`. */
const CLEAN_EXIT_CODE = 0;
afterEach(async () => {
  process.exitCode = CLEAN_EXIT_CODE;
});
const tempRoot = temporaryRoots();

describe('the epoch command of a managed application runner', () => {
  test('is dispatched next to deploy and bundle, and its exit status becomes the process status', async () => {
    const project = await createEpochProject({ journals: ['2026-09-24-production.md'] });
    const lines: string[] = [];
    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease },
      projectRoot: project.root,
      node: await releaseNodeContext({
        projectId: 'small-worker',
        deploymentId: 'primary',
        environment: 'production',
      }),
      args: ['epoch', 'due'],
      write: (line) => lines.push(line),
    });
    expect(lines.join('\n')).toContain('production/2026-09-24: slice DUE since');
    expect(process.exitCode).toBe(10);
  });

  test('a checkout without epoch journals is told how to get them', async () => {
    const root = await tempRoot('epochs-bare-');
    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease },
      projectRoot: root,
      node: await releaseNodeContext({
        projectId: 'small-worker',
        deploymentId: 'primary',
        environment: 'production',
      }),
      args: ['epoch', 'due'],
    });
    expect(process.exitCode).toBe(2);
  });

  test('the epochs a project declares ride on its one release project, for the runner and for any other entry', () => {
    const declared = boundManagedApplicationRelease({
      ...releaseInput,
      project: { ...releaseInput.project, epochs },
    });
    expect(declared.project.epochs).toEqual(epochs);
    expect(managedApplicationRelease.project.epochs).toBeUndefined();
    expect(() =>
      boundManagedApplicationRelease({
        ...releaseInput,
        project: { ...releaseInput.project, epochs: { probe: '../outside.ts' } },
      }),
    ).toThrow('inside its configured root');
  });

  test('repository-local epoch subcommands (due, init) run offline without node deployment-facts while host-reading subcommands stay on release-machine', async () => {
    const declaration = { managedApplicationRelease };
    expect(releaseCommandHalf(['epoch', 'due', '--json'], declaration, 'usage')).toBe(
      'repository',
    );
    expect(releaseCommandHalf(['epoch', '--json', 'due'], declaration, 'usage')).toBe(
      'repository',
    );
    expect(releaseCommandHalf(['epoch', 'init'], declaration, 'usage')).toBe(
      'repository',
    );
    for (const hostSubcommand of ['status', 'check', 'context', 'open']) {
      expect(releaseCommandHalf(['epoch', hostSubcommand], declaration, 'usage')).toBe(
        'release-machine',
      );
    }

    const project = await createEpochProject({ journals: ['2026-09-24-production.md'] });
    const lines: string[] = [];
    /* Deliberately supply no deployment binding and a poisoned node reader that fails if contacted. */
    await runReleaseProjectCommand({
      declaration,
      projectRoot: project.root,
      node: {
        askNode: async () => {
          throw new Error(
            'unexpected SSH / deployment-facts read during offline epoch command',
          );
        },
      },
      args: ['epoch', 'due', '--json'],
      write: (line) => lines.push(line),
    });
    expect(process.exitCode).toBe(10);
    const duePayload = JSON.parse(lines.join('\n'));
    expect(duePayload.epochId).toBe('production/2026-09-24');
    expect(duePayload.due).toBe(true);

    const freshRoot = await tempRoot('epochs-offline-init-');
    const initLines: string[] = [];
    await runReleaseProjectCommand({
      declaration,
      projectRoot: freshRoot,
      node: {
        askNode: async () => {
          throw new Error('unexpected SSH / deployment-facts read during epoch init');
        },
      },
      args: ['epoch', 'init'],
      write: (line) => initLines.push(line),
    });
    expect(process.exitCode).toBe(0);
    expect(initLines.join('\n')).toContain('docs/epochs/README.md');
  });
});
