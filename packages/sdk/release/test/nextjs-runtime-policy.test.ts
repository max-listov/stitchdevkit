import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { operationalChecks } from '../../src/doctor-operational-checks.ts';
import {
  inspectNextjsRuntimePolicy,
  nextjsRuntimeDoctorCheck,
} from '../../src/nextjs-runtime-policy.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

describe('inspectNextjsRuntimePolicy', () => {
  test('warns on missing route-cache runtimeStatePaths', () => {
    const verdict = inspectNextjsRuntimePolicy({
      processes: [
        {
          name: 'web',
          executable: 'packages/frontend/node_modules/.bin/next',
          interpreter: '/usr/local/bin/bun',
          interpreterArgs: ['--bun'],
          args: ['start'],
          outputs: ['packages/frontend/.next'],
          runtimeStatePaths: ['packages/frontend/.next/cache'],
        },
      ],
    });
    expect(verdict.status).toBe('warning');
    expect(verdict.matchedProcesses).toEqual(['web']);
    expect(verdict.findings.map((finding) => finding.code)).toEqual([
      'missing-route-cache-runtime-state',
    ]);
    expect(verdict.detail).toContain('packages/frontend/.next/server/route-cache');
  });

  test('detects bun executable with --bun next start and rejects prefix collision', () => {
    const verdict = inspectNextjsRuntimePolicy({
      processes: [
        {
          name: 'frontend',
          executable: '/usr/local/bin/bun',
          args: ['--bun', 'next', 'start', '-H', '127.0.0.1'],
          outputs: ['packages/frontend/.next/'],
          runtimeStatePaths: ['packages/frontend/.next/server/route'],
        },
      ],
    });
    expect(verdict.status).toBe('warning');
    expect(verdict.findings.map((finding) => finding.code)).toEqual([
      'missing-route-cache-runtime-state',
    ]);
  });

  test('passes when route-cache runtimeStatePaths is declared', () => {
    const verdict = inspectNextjsRuntimePolicy({
      processes: [
        {
          name: 'web',
          executable: 'packages/frontend/node_modules/.bin/next',
          interpreter: '/usr/local/bin/bun',
          interpreterArgs: ['--bun'],
          args: ['start'],
          outputs: ['packages/frontend/.next'],
          runtimeStatePaths: [
            './packages/frontend/.next/cache',
            'packages/frontend/.next/server/route-cache/',
          ],
        },
      ],
    });
    expect(verdict.status).toBe('passed');
    expect(verdict.findings).toEqual([]);
  });

  test('ignores non-Next.js processes', () => {
    const nonNext = nextjsRuntimeDoctorCheck({
      processes: [
        {
          name: 'api',
          executable: 'packages/backend/dist/index.js',
          interpreter: '/usr/local/bin/bun',
          interpreterArgs: ['--bun'],
          outputs: ['packages/backend/dist'],
          runtimeStatePaths: [],
        },
      ],
    });
    expect(nonNext).toBeNull();
  });
});

describe('devkit-doctor and release:check Next.js runtime contract integration', () => {
  test('operationalChecks emits non-blocking warning for misconfigured Next.js process and passes when fixed', async () => {
    const root = await tempRoot('nextjs-doctor-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      `export const releaseProject = {
        id: 'example-web',
        observation: { enabled: true },
        runtimeManifest: { targets: [], routes: [] },
        hostApps: { enabled: true },
        processSupervisor: { id: 'systemd' },
        processes: [
          {
            name: 'example-web',
            executable: 'packages/frontend/node_modules/.bin/next',
            interpreter: '/usr/local/bin/bun',
            args: ['start'],
            outputs: ['packages/frontend/.next'],
            runtimeStatePaths: ['packages/frontend/.next/cache'],
          },
        ],
      };\n`,
    );

    const warned = await operationalChecks(root, undefined);
    const check = warned.find((entry) => entry.id === 'nextjs-runtime-contract');
    expect(check).toMatchObject({
      id: 'nextjs-runtime-contract',
      status: 'warning',
      blocking: false,
    });
    expect(check?.detail).toContain('packages/frontend/.next/server/route-cache');

    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      `export const releaseProject = {
        id: 'example-web',
        observation: { enabled: true },
        runtimeManifest: { targets: [], routes: [] },
        hostApps: { enabled: true },
        processSupervisor: { id: 'systemd' },
        processes: [
          {
            name: 'example-web',
            executable: 'packages/frontend/node_modules/.bin/next',
            interpreter: '/usr/local/bin/bun',
            args: ['start'],
            outputs: ['packages/frontend/.next'],
            runtimeStatePaths: [
              'packages/frontend/.next/cache',
              'packages/frontend/.next/server/route-cache',
            ],
          },
        ],
      };\n`,
    );

    const passed = await operationalChecks(root, undefined);
    expect(passed.find((entry) => entry.id === 'nextjs-runtime-contract')).toMatchObject({
      id: 'nextjs-runtime-contract',
      status: 'passed',
      blocking: false,
    });

    // Partial/legacy process entries must not cascade failures into unrelated operational checks.
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      `export const releaseProject = {
        id: 'example-web',
        observation: { enabled: true },
        runtimeManifest: { targets: [], routes: [] },
        hostApps: { enabled: true },
        processes: [{ name: 'api', portEnv: ['PORT'] }],
      };\n`,
    );
    const partial = await operationalChecks(root, undefined);
    expect(partial.find((entry) => entry.id === 'release-observation')?.status).toBe(
      'passed',
    );
    expect(partial.find((entry) => entry.id === 'runtime-manifest')?.status).toBe(
      'passed',
    );
    expect(partial.find((entry) => entry.id === 'host-apps-registration')?.status).toBe(
      'passed',
    );
    expect(
      partial.find((entry) => entry.id === 'nextjs-runtime-contract'),
    ).toBeUndefined();
  });

  test('runPreDeployChecks announces Next.js runtime contract warnings', async () => {
    const root = await tempRoot('nextjs-predeploy-');
    await git(root, 'init', '--quiet', '-b', 'main');
    await git(root, 'config', 'user.email', 'release@example.invalid');
    await git(root, 'config', 'user.name', 'Release');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('ok');\n");
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'example-next', version: '1.0.0' }),
    );
    await writeFile(path.join(root, 'bun.lock'), 'lock\n');
    await git(root, 'add', '--all');
    await git(root, 'commit', '--quiet', '-m', 'init');

    const config = defineReleaseDeployConfig({
      project: boundReleaseProject({
        ...portableProject,
        database: undefined,
        runtimeManifest: undefined,
        processes: [
          {
            name: 'web',
            cwd: 'packages/frontend',
            executable: 'packages/frontend/node_modules/.bin/next',
            interpreter: '/usr/local/bin/bun',
            args: ['start'],
            outputs: ['packages/frontend/.next'],
            runtimeStatePaths: ['packages/frontend/.next/cache'],
            stateRootEnv: [],
            stopTimeoutMs: 15_000,
            logs: {
              out: 'logs/web-out.log',
              error: 'logs/web-err.log',
              combined: 'logs/web.log',
            },
          },
        ],
      }),
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    });

    const lines: string[] = [];
    await runPreDeployChecks(config, (line) => lines.push(line));
    expect(
      lines.some(
        (line) =>
          line.startsWith('⚠') &&
          line.includes('packages/frontend/.next/server/route-cache'),
      ),
    ).toBeTrue();
  });
});
