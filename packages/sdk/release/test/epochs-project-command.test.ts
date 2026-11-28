import { afterEach, describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { EpochsDeclarationSchema } from '../src/epochs/baseline-contract.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { createEpochProject } from './epochs-project-fixture.ts';

type EpochsDeclaration = z.infer<typeof EpochsDeclarationSchema>;

const releaseInput: DefineManagedApplicationReleaseInput = {
  application: {
    id: 'small-worker',
    entrypoint: 'dist/index.js',
    inputs: ['src/**', 'package.json', 'bun.lock'],
    outputs: ['dist'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
    runtime: {
      mode: 'systemd',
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
const managedApplicationRelease = defineManagedApplicationRelease(releaseInput);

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
      args: ['epoch', 'due'],
    });
    expect(process.exitCode).toBe(2);
  });

  test('the epochs a project declares ride on its one release project, for the runner and for any other entry', () => {
    const declared = defineManagedApplicationRelease({
      ...releaseInput,
      project: { ...releaseInput.project, epochs },
    });
    expect(declared.project.epochs).toEqual(epochs);
    expect(managedApplicationRelease.project.epochs).toBeUndefined();
    expect(() =>
      defineManagedApplicationRelease({
        ...releaseInput,
        project: { ...releaseInput.project, epochs: { probe: '../outside.ts' } },
      }),
    ).toThrow('inside its configured root');
  });
});
