import { describe, expect, test } from 'bun:test';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import {
  bunApiRole,
  nextAppRole,
  telegramBotRole,
} from '../src/managed-application/role-presets.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';

const SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' };
const PM2: Extract<
  DefineManagedApplicationReleaseInput['application']['runtime'],
  { mode: 'pm2' }
> = {
  mode: 'pm2',
  runtimeRoot: '/srv/app',
  environmentFile: '/etc/app/prod.env',
};
const BASE_PROJECT: DefineManagedApplicationReleaseInput['project'] = {
  branch: 'main',
  sshHost: 'prod.example.invalid',
  repositoryRoot: '/srv/app/repo.git',
  stateDirectories: ['logs', 'runtime'],
  runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
};
const READINESS = { verify: async () => undefined };

function assertCommandsMatchGraph(
  release: ReturnType<typeof defineManagedApplicationRelease>,
) {
  const expectedGates = [
    ...new Set([
      ...release.componentGraph.universalGates,
      ...release.componentGraph.components.flatMap((component) => component.gates),
    ]),
  ].sort();
  const expectedBuilds = [
    ...new Set(
      release.componentGraph.components.flatMap((component) => component.builds),
    ),
  ].sort();
  expect(Object.keys(release.project.componentCommands?.gates ?? {}).sort()).toEqual(
    expectedGates,
  );
  expect(Object.keys(release.project.componentCommands?.builds ?? {}).sort()).toEqual(
    expectedBuilds,
  );
}

describe('per-role managed application componentCommands', () => {
  test('nextAppRole, bunApiRole and telegramBotRole omit orphaned preset commands and keep passport schema unchanged', () => {
    const nextOnly = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
        roles: [nextAppRole({ id: 'frontend', port: 3_000 })],
      },
      project: BASE_PROJECT,
    });

    expect(Object.keys(nextOnly.project.componentCommands?.builds ?? {})).toEqual([
      'frontend-build',
    ]);
    expect(Object.keys(nextOnly.project.componentCommands?.gates ?? {}).sort()).toEqual([
      'frontend-check',
      'frontend-test',
    ]);
    expect(nextOnly.project.componentCommands?.builds['app-build']).toBeUndefined();
    expect(nextOnly.project.componentCommands?.gates['app-check']).toBeUndefined();
    expect(nextOnly.project.componentCommands?.gates['app-test']).toBeUndefined();
    expect(nextOnly.project.componentCommands?.gates['app-lifecycle']).toBeUndefined();
    expect(nextOnly.project.managedApplicationComponents).toEqual({
      model: 'per-role',
      roles: [{ id: 'frontend', gates: ['frontend-check', 'frontend-test'] }],
    });
    assertCommandsMatchGraph(nextOnly);

    const withUniversalAndParts = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
        universalGates: [{ id: 'schema-check', script: 'check:schema' }],
        parts: [
          {
            id: 'shared',
            inputs: ['packages/shared/**'],
            outputs: ['packages/shared/dist'],
            scripts: { build: 'build:shared', check: 'check:shared' },
          },
        ],
        roles: [
          bunApiRole({
            id: 'api',
            dir: 'apps/api',
            port: 4_000,
            portEnvironmentName: 'API_PORT',
            componentDependencies: ['shared'],
          }),
          nextAppRole({
            id: 'frontend',
            dir: 'apps/frontend',
            port: 3_000,
            portEnvironmentName: 'PORT',
          }),
          telegramBotRole({
            id: 'bot',
            dir: 'apps/bot',
            tokenEnv: 'BOT_TOKEN',
            apiRootEnv: 'TELEGRAM_API_ROOT',
          }),
        ],
      },
      project: BASE_PROJECT,
    });

    expect(
      Object.keys(withUniversalAndParts.project.componentCommands?.builds ?? {}).sort(),
    ).toEqual(['api-build', 'bot-build', 'frontend-build', 'shared-build']);
    expect(
      Object.keys(withUniversalAndParts.project.componentCommands?.gates ?? {}).sort(),
    ).toEqual([
      'api-check',
      'api-test',
      'bot-check',
      'bot-test',
      'frontend-check',
      'frontend-test',
      'schema-check',
      'shared-check',
    ]);
    assertCommandsMatchGraph(withUniversalAndParts);
    expect(() =>
      defineReleaseDeployConfig({
        project: withUniversalAndParts.project,
        projectRoot: '/srv/checkout',
        artifactRoot: '/srv/checkout/.release-artifacts',
        runnerEntrypoint: '/srv/checkout/scripts/release/runner.ts',
        componentGraph: withUniversalAndParts.componentGraph,
      }),
    ).not.toThrow();

    // Runtime manifest / sealed passport wire compatibility: no build-time keys enter the passport.
    const manifest = createProductionRuntimeManifest({
      project: nextOnly.project,
      repositoryId: 'owner/app',
      placements: [
        {
          domain: 'app.example.invalid',
          environment: 'production',
          target: 'frontend',
          port: 3_000,
        },
      ],
      releaseSha: 'a'.repeat(40),
      previousSha: null,
    });
    const runtimeDeclaration = manifest?.managedApplicationRuntime?.declaration;
    expect(runtimeDeclaration).toBeDefined();
    expect(() =>
      ManagedApplicationRuntimeDeclarationSchema.parse(runtimeDeclaration),
    ).not.toThrow();
    expect(Object.keys(runtimeDeclaration ?? {})).not.toContain(
      'managedApplicationComponents',
    );
    expect(Object.keys(runtimeDeclaration ?? {})).not.toContain('componentModel');
    expect(Object.keys(runtimeDeclaration?.roles[0] ?? {})).not.toContain('gates');
  });

  test('handles role.id === application.id, zero-gate roles, universalGates collisions and single-component preservation', () => {
    const sameIdRole = defineManagedApplicationRelease({
      application: {
        id: 'web',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
        roles: [
          nextAppRole({
            id: 'web',
            port: 3_000,
            scripts: { build: 'build:web', check: 'check:web' },
          }),
        ],
      },
      project: BASE_PROJECT,
    });
    expect(Object.keys(sameIdRole.project.componentCommands?.builds ?? {})).toEqual([
      'web-build',
    ]);
    expect(sameIdRole.project.componentCommands?.builds['web-build']?.args).toEqual([
      'run',
      'build:web',
    ]);
    expect(Object.keys(sameIdRole.project.componentCommands?.gates ?? {})).toEqual([
      'web-check',
    ]);
    expect(sameIdRole.project.componentCommands?.gates['web-check']?.args).toEqual([
      'run',
      'check:web',
    ]);
    expect(sameIdRole.project.componentCommands?.gates['web-test']).toBeUndefined();
    expect(sameIdRole.project.componentCommands?.gates['web-lifecycle']).toBeUndefined();
    assertCommandsMatchGraph(sameIdRole);

    // Hand-written per-role component without scripts produces zero gates and runs cleanly.
    const zeroGateRole = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
        roles: [
          {
            id: 'worker',
            entrypoint: 'dist/worker.js',
            inputs: ['src/**'],
            outputs: ['dist'],
          },
        ],
      },
      project: BASE_PROJECT,
      readiness: READINESS,
    });
    expect(Object.keys(zeroGateRole.project.componentCommands?.builds ?? {})).toEqual([
      'worker-build',
    ]);
    expect(zeroGateRole.project.componentCommands?.gates).toEqual({});
    assertCommandsMatchGraph(zeroGateRole);

    // In per-role mode, <appId>-lifecycle is free for universalGates, while role gates remain reserved.
    const perRoleUniversal = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
        universalGates: [{ id: 'app-lifecycle', script: 'lifecycle' }],
        roles: [nextAppRole({ id: 'frontend', port: 3_000 })],
      },
      project: BASE_PROJECT,
    });
    expect(
      Object.keys(perRoleUniversal.project.componentCommands?.gates ?? {}).sort(),
    ).toEqual(['app-lifecycle', 'frontend-check', 'frontend-test']);
    expect(() =>
      defineManagedApplicationRelease({
        application: {
          id: 'app',
          scripts: SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: PM2,
          universalGates: [{ id: 'frontend-check', script: 'check' }],
          roles: [nextAppRole({ id: 'frontend', port: 3_000 })],
        },
        project: BASE_PROJECT,
      }),
    ).toThrow(/collides with a derived managed application gate/);

    // Single-component modes (roles: [] and named roles without per-role inputs/outputs) keep preset commands.
    for (const roles of [
      [],
      [{ id: 'api', entrypoint: 'dist/index.js', portEnvironmentName: 'PORT' }],
    ]) {
      const single = defineManagedApplicationRelease({
        application: {
          id: 'app',
          entrypoint: 'dist/index.js',
          inputs: ['src/**'],
          outputs: ['dist'],
          scripts: SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: PM2,
          roles,
        },
        project: BASE_PROJECT,
        readiness: READINESS,
      });
      expect(single.project.managedApplicationComponents).toBeUndefined();
      expect(Object.keys(single.project.componentCommands?.builds ?? {})).toEqual([
        'app-build',
      ]);
      expect(Object.keys(single.project.componentCommands?.gates ?? {}).sort()).toEqual([
        'app-check',
        'app-lifecycle',
        'app-test',
      ]);
      assertCommandsMatchGraph(single);
    }

    // In single-component mode, <appId>-lifecycle remains reserved against universalGates.
    expect(() =>
      defineManagedApplicationRelease({
        application: {
          id: 'app',
          entrypoint: 'dist/index.js',
          inputs: ['src/**'],
          outputs: ['dist'],
          scripts: SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: PM2,
          universalGates: [{ id: 'app-lifecycle', script: 'lifecycle' }],
        },
        project: BASE_PROJECT,
        readiness: READINESS,
      }),
    ).toThrow(/collides with a derived managed application gate/);
  });

  test('defineReleaseProject fails closed on invalid managedApplicationComponents or missing commands', () => {
    const perRole = defineManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
        roles: [nextAppRole({ id: 'frontend', port: 3_000 })],
      },
      project: BASE_PROJECT,
    }).project;

    const single = defineManagedApplicationRelease({
      application: {
        id: 'app',
        entrypoint: 'dist/index.js',
        inputs: ['src/**'],
        outputs: ['dist'],
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: PM2,
      },
      project: BASE_PROJECT,
      readiness: READINESS,
    }).project;

    // Stripping managedApplicationRuntime (e.g. a consumer replacing componentCommands with a custom graph)
    // remains compatible and drops dangling managedApplicationComponents from the returned project.
    const { managedApplicationRuntime: _omitRuntime, ...customBase } = perRole;
    const customProject = defineReleaseProject({
      ...customBase,
      componentCommands: {
        gates: {},
        builds: {
          'custom-build': {
            executable: 'bun',
            args: ['run', 'build'],
            cwd: '.',
            dependsOn: [],
          },
        },
      },
    });
    expect(customProject.managedApplicationRuntime).toBeUndefined();
    expect(customProject.managedApplicationComponents).toBeUndefined();

    expect(() =>
      defineReleaseProject({
        ...perRole,
        componentCommands: undefined,
      }),
    ).toThrow(/managed-application-runtime build is required: frontend-build/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [{ id: 'frontend', gates: ['backend-check'] }],
        },
      }),
    ).toThrow(/per-role gate backend-check does not belong to role frontend/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        managedApplicationRuntime: perRole.managedApplicationRuntime
          ? { ...perRole.managedApplicationRuntime, roles: [] }
          : undefined,
      }),
    ).toThrow(/per-role components require declared roles/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [
            { id: 'frontend', gates: ['frontend-check', 'frontend-test'] },
            { id: 'frontend', gates: [] },
          ],
        },
      }),
    ).toThrow(/per-role component id is duplicated: frontend/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [
            { id: 'frontend', gates: ['frontend-check', 'frontend-test'] },
            { id: 'ghost', gates: [] },
          ],
        },
      }),
    ).toThrow(/per-role component references unknown role: ghost/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [{ id: 'ghost', gates: [] }],
        },
      }),
    ).toThrow(/per-role component is missing for role: frontend/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [{ id: 'frontend', gates: ['frontend-check', 'frontend-check'] }],
        },
      }),
    ).toThrow(/per-role gate is duplicated for frontend: frontend-check/);

    expect(() =>
      defineReleaseProject({
        ...perRole,
        componentCommands: {
          gates: perRole.componentCommands?.gates ?? {},
          builds: {},
        },
      }),
    ).toThrow(/managed-application-runtime build is required: frontend-build/);

    const { 'frontend-check': _droppedGate, ...remainingPerRoleGates } =
      perRole.componentCommands?.gates ?? {};
    expect(() =>
      defineReleaseProject({
        ...perRole,
        componentCommands: {
          gates: remainingPerRoleGates,
          builds: perRole.componentCommands?.builds ?? {},
        },
      }),
    ).toThrow(/managed-application-runtime gate is required: frontend-check/);

    const { 'app-test': _droppedSingleGate, ...remainingSingleGates } =
      single.componentCommands?.gates ?? {};
    expect(() =>
      defineReleaseProject({
        ...single,
        componentCommands: {
          gates: remainingSingleGates,
          builds: single.componentCommands?.builds ?? {},
        },
      }),
    ).toThrow(/managed-application-runtime gate is required: app-test/);
  });
});
