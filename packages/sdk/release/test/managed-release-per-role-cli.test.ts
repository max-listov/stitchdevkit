import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import type { ProjectRetiredHandoffTarget } from '../src/deployment/project-retired-handoff.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { nextAppRole } from '../src/managed-application/role-presets.ts';
import { runEveryReleaseGate } from '../src/plan/gate-execution.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');
const RELEASE_CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');

describe('per-role managed application devkit-release CLI', () => {
  test('devkit-release check and gate run each gate and build exactly once on a Next.js nextAppRole fixture', async () => {
    const root = await tempRoot('devkit-release-per-role-next-');
    const logDir = await tempRoot('devkit-release-per-role-log-');
    const invocationLog = path.join(logDir, 'invocations.log');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));

    await writeFile(
      path.join(root, 'scripts/record-step.ts'),
      [
        "import { appendFile, mkdir, open, unlink, writeFile } from 'node:fs/promises';",
        "import path from 'node:path';",
        'const step = process.argv[2];',
        `const logFile = ${JSON.stringify(invocationLog)};`,
        'if (!step) process.exit(2);',
        "if (step === 'build') {",
        "  await mkdir('.next', { recursive: true });",
        "  const lockPath = path.join('.next', 'lock');",
        "  const lock = await open(lockPath, 'wx');",
        '  try {',
        "    await writeFile(path.join('.next', 'build-id'), 'ok\\n');",
        '  } finally {',
        '    await lock.close();',
        '    await unlink(lockPath);',
        '  }',
        '}',
        "await appendFile(logFile, step + '\\n');",
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'fixture-next-app',
          version: '1.0.0',
          private: true,
          packageManager: `bun@${Bun.version}`,
          scripts: {
            check: 'bun scripts/record-step.ts check',
            test: 'bun scripts/record-step.ts test',
            build: 'bun scripts/record-step.ts build',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(path.join(root, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n.next\n');
    await writeFile(path.join(root, 'src/index.ts'), 'export const ok = true;\n');
    await writeFile(
      path.join(root, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: { project: 'app', repositoryId: 'owner/app' },
          domain: {
            sites: [
              {
                domain: 'app.example.invalid',
                environment: 'production',
                target: 'frontend',
                port: 3_000,
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      [
        `import { defineManagedApplicationRelease, nextAppRole } from ${JSON.stringify(RELEASE_INDEX)};`,
        'export const managedApplicationRelease = defineManagedApplicationRelease({',
        '  application: {',
        "    id: 'app',",
        "    scripts: { check: 'check', test: 'test', build: 'build' },",
        "    gateExecution: 'source',",
        '    resourceBudget: { memoryMb: 512, cpuPercent: 100 },',
        '    runtime: {',
        "      mode: 'pm2',",
        "      runtimeRoot: '/srv/app',",
        "      environmentFile: '/etc/app/prod.env',",
        '    },',
        '    roles: [',
        '      nextAppRole({',
        "        id: 'frontend',",
        '        port: 3_000,',
        "        portEnvironmentName: 'PORT',",
        "        mode: 'pm2',",
        '      }),',
        '    ],',
        '    routes: [',
        '      {',
        "        id: 'web',",
        "        targetId: 'frontend',",
        "        tls: { owner: 'none' },",
        '      },',
        '    ],',
        '  },',
        '  project: {',
        "    branch: 'main',",
        "    sshHost: 'prod.example.invalid',",
        "    repositoryRoot: '/srv/app/repo.git',",
        "    stateDirectories: ['logs', 'runtime'],",
        "    productReleaseNotApplicable: 'fixture without product version',",
        "    availabilityMeasurementNotApplicable: 'fixture without public probe',",
        "    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\\\bReferenceError\\\\b'] },",
        '    commands: {',
        "      install: { executable: 'bun', args: ['-e', '0'] },",
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
    );

    for (const args of [
      ['init', '-b', 'main'],
      ['config', 'user.name', 'Test'],
      ['config', 'user.email', 'test@example.invalid'],
      ['add', '-A'],
      ['commit', '-m', 'init'],
    ]) {
      const git = await runProcess(['git', ...args], root);
      expect(git.exitCode).toBe(0);
    }

    const realDevkitRoot = await realpath(devkitPackageRoot);
    const version = devkitVersion();
    const devkit: Parameters<typeof runDevkitRelease>[0]['devkit'] = {
      verify: async () => ({
        source: 'npm',
        version,
        installedPaths: [realDevkitRoot],
      }),
    };

    const readCounts = async () => {
      const lines = (await readFile(invocationLog, 'utf8')).trim().split('\n');
      const counts: Record<string, number> = {};
      for (const line of lines) counts[line] = (counts[line] ?? 0) + 1;
      return counts;
    };

    await runDevkitRelease({ cwd: root, program: RELEASE_CLI, args: ['check'], devkit });
    expect(await readCounts()).toEqual({ check: 1, test: 1, build: 1 });

    await runDevkitRelease({
      cwd: root,
      program: RELEASE_CLI,
      args: ['gate', '--local'],
      devkit,
    });
    expect(await readCounts()).toEqual({ check: 2, test: 2, build: 1 });
  }, 120_000);

  test('runEveryReleaseGate returns early for zero-gate per-role projects without probing retired handoff, while honoring AbortSignal', async () => {
    const baseProject = {
      branch: 'main',
      sshHost: 'prod.example.invalid',
      repositoryRoot: '/srv/app/repo.git',
      stateDirectories: ['logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    };
    const runtime: { mode: 'pm2'; runtimeRoot: string; environmentFile: string } = {
      mode: 'pm2',
      runtimeRoot: '/srv/app',
      environmentFile: '/etc/app/prod.env',
    };
    const zeroGate = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: { check: 'check', test: 'test', build: 'build' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime,
        roles: [
          {
            id: 'worker',
            entrypoint: 'dist/worker.js',
            inputs: ['src/**'],
            outputs: ['dist'],
          },
        ],
      },
      project: baseProject,
      readiness: { verify: async () => undefined },
    });
    const gated = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: { check: 'check', test: 'test', build: 'build' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime,
        roles: [nextAppRole({ id: 'frontend', port: 3_000 })],
      },
      project: baseProject,
    });
    const root = await tempRoot('zero-gate-early-return-');
    const corruptCatalog = path.join(root, 'corrupt-catalog.json');
    await writeFile(corruptCatalog, '{not-json\n');
    const corruptLocalHandoff: ProjectRetiredHandoffTarget = {
      mode: 'local',
      localLocation: { stateRoot: root, catalogFile: corruptCatalog },
    };

    // Positive control: a project with declared gates reaches withProjectRetiredHandoff and fails on corrupt catalog.
    await expect(
      runEveryReleaseGate({
        project: gated.project,
        projectRoot: root,
        retiredDeploymentHandoff: corruptLocalHandoff,
      }),
    ).rejects.toThrow(/JSON Parse error|retired-deployment-handoff-node-corrupt/);

    // Zero-gate per-role project skips withProjectRetiredHandoff and returns [].
    expect(
      await runEveryReleaseGate({
        project: zeroGate.project,
        projectRoot: root,
        retiredDeploymentHandoff: corruptLocalHandoff,
      }),
    ).toEqual([]);

    // Aborted signal fails closed even with zero gates.
    const aborted = new AbortController();
    aborted.abort(new Error('zero-gate-aborted'));
    await expect(
      runEveryReleaseGate({
        project: zeroGate.project,
        projectRoot: root,
        signal: aborted.signal,
      }),
    ).rejects.toThrow('zero-gate-aborted');
  });
});
