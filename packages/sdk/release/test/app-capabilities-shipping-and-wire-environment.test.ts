import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { deriveShippingPaths } from '../src/app/app-tree.ts';
import { defineApp, telegramBot } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import {
  assertReleaseProcessBindingEnvironment,
  getReleaseProcessBindingEnvironment,
} from '../src/contract/environment.ts';
import { defineReleaseProject, repositoryHalf } from '../src/contract/project.ts';
import { renderUnitWireServices } from '../src/node/service/systemd-wire-services.ts';
import { RepositoryProductReleaseDeclarationSchema } from '../src/product/product-release-contract.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

describe('defineApp Telegram bot capabilities and standalone codegen', () => {
  test('supports stateExporter, resourceLimits, telegramBot application-state readiness, and standalone generate', async () => {
    const root = await tempRoot('define-app-bot-caps-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'sample-bot',
        private: true,
        scripts: {
          check: 'tsc --noEmit',
          test: 'bun test',
          build: 'bun build src/index.ts --outdir dist',
          'db:generate': 'prisma generate',
        },
      }),
    );

    const app = defineApp({
      id: 'sample-bot',
      stateExporter: 'stitchkit-application-snapshot/v1',
      resourceLimits: {
        gates: { memoryMb: 1024 },
        builds: { memoryMb: 768 },
      },
      generate: 'db:generate',
      roles: {
        bot: telegramBot({
          apiRoot: 'https://api.telegram.org',
          readiness: { kind: 'application-state', timeoutMs: 15_000 },
        }),
      },
    });

    const expanded = await expandApp(app, root);
    expect(expanded.project.managedApplicationRuntime?.stateExporter).toBe(
      'stitchkit-application-snapshot/v1',
    );
    expect(expanded.project.commands.generate).toEqual({
      executable: 'bun',
      args: ['run', 'db:generate'],
    });
    expect(expanded.project.database).toBeUndefined();
    const runtimeBindings = expanded.project.processSupervisor.runtimeBindings;
    expect(runtimeBindings?.kind).toBe('systemd');
    if (runtimeBindings?.kind === 'systemd') {
      expect(runtimeBindings.processes['sample-bot-bot']?.boot?.probe).toEqual({
        kind: 'application-state',
        timeoutMs: 15_000,
      });
    }
    const buildCommands = Object.values(expanded.project.componentCommands?.builds ?? {});
    expect(buildCommands.length).toBeGreaterThan(0);
    for (const buildCommand of buildCommands) {
      expect(buildCommand.buildResourceLimits).toEqual({ memoryMb: 768 });
    }
    const gateCommands = Object.values(expanded.project.componentCommands?.gates ?? {});
    expect(gateCommands.length).toBeGreaterThan(0);
    for (const gateCommand of gateCommands) {
      expect(gateCommand.buildResourceLimits).toEqual({ memoryMb: 1024 });
    }
  });
});

describe('RepositoryReleaseProject binding environment, systemd boot.wireServices validation, shippingPaths, and public export', () => {
  test('getReleaseProcessBindingEnvironment and assertReleaseProcessBindingEnvironment accept RepositoryReleaseProject and include systemd boot.wireServices socketEnvironment', async () => {
    const fixture = await createReleaseFixture();
    const [declared] = fixture.project.processes;
    if (!declared) throw new Error('fixture process missing');
    const wireService = {
      id: 'sample.control',
      descriptor: 'build-output/wire/control.json',
      endpointPath: '/v1/control',
      socketEnvironment: 'SAMPLE_CONTROL_SOCKET',
    };
    const repoProject = defineReleaseProject({
      ...repositoryHalf(fixture.project),
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      processes: [
        {
          ...declared,
          executable: 'build-output/index.js',
          outputs: ['build-output'],
        },
      ],
      processSupervisor: createSystemdSupervisor({
        processes: {
          [declared.name]: {
            unit: 'sample-api.service',
            boot: {
              launcher: '/usr/bin/bun',
              user: 'sample',
              group: 'sample',
              wireServices: [wireService],
              probe: { kind: 'application-state', timeoutMs: 1_000 },
            },
          },
        },
      }),
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      runtimeManifest: {
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'sample-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { app: 'sample', process: 'api', log: { kind: 'journal' } },
          },
        ],
      },
    });

    const binding = {
      sha: fixture.sha,
      releaseRoot: path.join(fixture.runtimeRoot, 'releases', fixture.sha),
      stateRoot: path.join(fixture.runtimeRoot, 'state'),
    };
    const expectedSocket = renderUnitWireServices({
      unit: 'sample-api.service',
      releaseRoot: binding.releaseRoot,
      services: [wireService],
    }).environment[0]?.[1];
    expect(expectedSocket).toBeDefined();

    const env = getReleaseProcessBindingEnvironment(repoProject, declared.name, binding);
    expect(env.SAMPLE_CONTROL_SOCKET).toBe(expectedSocket);

    expect(
      assertReleaseProcessBindingEnvironment(repoProject, declared.name, binding, env),
    ).toMatchObject({ SAMPLE_CONTROL_SOCKET: expectedSocket });

    /* Negative control: wrong socket path is rejected. */
    expect(() =>
      assertReleaseProcessBindingEnvironment(repoProject, declared.name, binding, {
        ...env,
        SAMPLE_CONTROL_SOCKET: '/tmp/wrong.sock',
      }),
    ).toThrow('Wire service socket environment differs: SAMPLE_CONTROL_SOCKET');
  });

  test('defineReleaseProject rejects systemd boot.wireServices descriptor outside process.outputs', async () => {
    const fixture = await createReleaseFixture();
    const [declared] = fixture.project.processes;
    if (!declared) throw new Error('fixture process missing');

    expect(() =>
      defineReleaseProject({
        ...repositoryHalf(fixture.project),
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processes: [
          {
            ...declared,
            executable: 'build-output/index.js',
            outputs: ['build-output'],
          },
        ],
        processSupervisor: createSystemdSupervisor({
          processes: {
            [declared.name]: {
              unit: 'sample-api.service',
              boot: {
                launcher: '/usr/bin/bun',
                user: 'sample',
                group: 'sample',
                wireServices: [
                  {
                    id: 'sample.outside',
                    descriptor: 'other-dir/wire.json',
                    endpointPath: '/v1/outside',
                    socketEnvironment: 'OUTSIDE_SOCKET',
                  },
                ],
                probe: { kind: 'application-state', timeoutMs: 1_000 },
              },
            },
          },
        }),
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
        runtimeManifest: {
          policy: {
            mode: 'production',
            dev: false,
            watch: false,
            hmr: false,
            build: false,
            typecheck: false,
          },
          targets: [
            {
              kind: 'systemd',
              id: 'api',
              unit: 'sample-api.service',
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: [],
              resourceBudget: { memoryMb: 256, cpuPercent: 50 },
              operator: { app: 'sample', process: 'api', log: { kind: 'journal' } },
            },
          ],
        },
      }),
    ).toThrow(/belong to a declared output/u);
  });

  test('exports RepositoryProductReleaseDeclarationSchema from stitchdevkit/release', () => {
    const parsed = RepositoryProductReleaseDeclarationSchema.parse({
      target: 'production',
      unit: {
        id: 'sample-app',
        kind: 'application',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['package.json', 'src'],
        versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        targets: ['production'],
        members: [],
      },
    });
    expect(parsed.target).toBe('production');
    expect(parsed.unit.id).toBe('sample-app');
    expect(
      RepositoryProductReleaseDeclarationSchema.safeParse({
        target: 'production',
        registryFile: '/var/lib/example/registry.json',
        unit: parsed.unit,
      }).success,
    ).toBe(false);
  });

  test('deriveShippingPaths excludes working-tree-deleted tracked files', async () => {
    const root = await tempRoot('shipping-paths-deleted-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'package.json'), '{"name":"sample"}\n');
    await writeFile(path.join(root, 'src/index.ts'), 'export const x = 1;\n');
    await writeFile(path.join(root, 'ecosystem.config.cjs'), 'module.exports = {};\n');

    expect((await runProcess(['git', 'init'], root)).exitCode).toBe(0);
    expect(
      (await runProcess(['git', 'config', 'user.email', 'test@example.com'], root))
        .exitCode,
    ).toBe(0);
    expect(
      (await runProcess(['git', 'config', 'user.name', 'Test User'], root)).exitCode,
    ).toBe(0);
    expect(
      (
        await runProcess(
          ['git', 'add', 'package.json', 'src/index.ts', 'ecosystem.config.cjs'],
          root,
        )
      ).exitCode,
    ).toBe(0);
    expect((await runProcess(['git', 'commit', '-m', 'initial'], root)).exitCode).toBe(0);

    /* Unstaged deletion in working tree must be excluded from derived shippingPaths. */
    await rm(path.join(root, 'ecosystem.config.cjs'));
    const paths = await deriveShippingPaths(root);
    expect(paths).toContain('package.json');
    expect(paths).toContain('src');
    expect(paths).not.toContain('ecosystem.config.cjs');
  });
});
