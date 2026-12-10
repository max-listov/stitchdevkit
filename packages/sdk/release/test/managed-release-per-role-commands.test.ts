import { describe, expect, test } from 'bun:test';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import {
  bunApiRole,
  nextAppRole,
  telegramBotRole,
} from '../src/managed-application/role-presets.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
  boundReleaseProject,
} from './fixtures/bound-release-project.ts';

const SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' };
const PER_ROLE_SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle' };
const SYSTEMD: BoundManagedApplicationReleaseInput['application']['runtime'] = {
  runtimeRoot: '/srv/app',
  environmentFile: '/etc/app/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'app',
  group: 'app',
};
const BASE_PROJECT: BoundManagedApplicationReleaseInput['project'] = {
  branch: 'main',
  sshHost: 'prod.example.invalid',
  repositoryRoot: '/srv/app/repo.git',
  stateDirectories: ['logs', 'runtime'],
  runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
};
const READINESS = { verify: async () => undefined };

function assertCommandsMatchGraph(
  release: ReturnType<typeof boundManagedApplicationRelease>,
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
  test('nextAppRole, bunApiRole and telegramBotRole omit the orphaned preset build, run the application gates once and keep passport schema unchanged', () => {
    const nextOnly = boundManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: PER_ROLE_SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
        roles: [nextAppRole({ id: 'frontend' })],
      },
      project: BASE_PROJECT,
    });

    expect(Object.keys(nextOnly.project.componentCommands?.builds ?? {})).toEqual([
      'frontend-build',
    ]);
    // The role preset's `check` and `test` in the application's package are the application's
    // gates, so they run once, under the application's ids.
    expect(Object.keys(nextOnly.project.componentCommands?.gates ?? {}).sort()).toEqual([
      'app-check',
      'app-lifecycle',
      'app-test',
    ]);
    expect(nextOnly.project.componentCommands?.builds['app-build']).toBeUndefined();
    expect(nextOnly.componentGraph.universalGates).toEqual([
      'app-check',
      'app-lifecycle',
      'app-test',
    ]);
    expect(nextOnly.project.managedApplicationComponents).toEqual({
      model: 'per-role',
      roles: [{ id: 'frontend', gates: [] }],
    });
    assertCommandsMatchGraph(nextOnly);

    const withUniversalAndParts = boundManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: PER_ROLE_SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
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
            portEnvironmentName: 'API_PORT',
            componentDependencies: ['shared'],
          }),
          nextAppRole({
            id: 'frontend',
            dir: 'apps/frontend',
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
      'app-check',
      'app-lifecycle',
      'app-test',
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
          servedPort: null,
        },
      ],
      releaseSha: 'a'.repeat(40),
      previousSha: null,
      issuedPorts: { PORT: '3000' },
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

  test('handles role.id === application.id, roles without gates of their own, universalGates collisions and single-component preservation', () => {
    // A role named like the application builds under its own id, but its gate cannot take the id of
    // the application gate that runs once per release.
    const sameIdRole = boundManagedApplicationRelease({
      application: {
        id: 'web',
        scripts: PER_ROLE_SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
        roles: [nextAppRole({ id: 'web', scripts: { build: 'build:web' } })],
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
    expect(Object.keys(sameIdRole.project.componentCommands?.gates ?? {}).sort()).toEqual(
      ['web-check', 'web-lifecycle', 'web-test'],
    );
    expect(sameIdRole.project.componentCommands?.gates['web-check']?.args).toEqual([
      'run',
      'check',
    ]);
    assertCommandsMatchGraph(sameIdRole);
    expect(() =>
      boundManagedApplicationRelease({
        application: {
          id: 'web',
          scripts: PER_ROLE_SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: SYSTEMD,
          roles: [
            nextAppRole({
              id: 'web',
              scripts: { build: 'build:web', check: 'check:web' },
            }),
          ],
        },
        project: BASE_PROJECT,
      }),
    ).toThrow(
      /role web gate web-check runs check:web and collides with the application gate web-check/,
    );

    // A hand-written per-role component without scripts still runs the application's gates.
    const zeroGateRole = boundManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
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
    expect(
      Object.keys(zeroGateRole.project.componentCommands?.gates ?? {}).sort(),
    ).toEqual(['app-check', 'app-lifecycle', 'app-test']);
    expect(zeroGateRole.componentGraph.components[0]?.gates).toEqual([]);
    assertCommandsMatchGraph(zeroGateRole);

    // The application gates stay reserved against universalGates in per-role mode, as do role gates.
    for (const id of ['app-lifecycle', 'frontend-check'])
      expect(() =>
        boundManagedApplicationRelease({
          application: {
            id: 'app',
            scripts: PER_ROLE_SCRIPTS,
            resourceBudget: { memoryMb: 512, cpuPercent: 100 },
            runtime: SYSTEMD,
            universalGates: [{ id, script: 'lifecycle' }],
            roles: [nextAppRole({ id: 'frontend' })],
          },
          project: BASE_PROJECT,
        }),
      ).toThrow(/collides with a derived managed application gate/);

    // Single-component modes (roles: [] and named roles without per-role inputs/outputs) keep preset commands.
    for (const roles of [
      [],
      [{ id: 'api', entrypoint: 'dist/index.js', portEnvironmentName: 'PORT' }],
    ]) {
      const single = boundManagedApplicationRelease({
        application: {
          id: 'app',
          entrypoint: 'dist/index.js',
          inputs: ['src/**'],
          outputs: ['dist'],
          scripts: SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: SYSTEMD,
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
      boundManagedApplicationRelease({
        application: {
          id: 'app',
          entrypoint: 'dist/index.js',
          inputs: ['src/**'],
          outputs: ['dist'],
          scripts: SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: SYSTEMD,
          universalGates: [{ id: 'app-lifecycle', script: 'lifecycle' }],
        },
        project: BASE_PROJECT,
        readiness: READINESS,
      }),
    ).toThrow(/collides with a derived managed application gate/);
  });

  test('defineReleaseProject fails closed on invalid managedApplicationComponents or missing commands', () => {
    const perRole = boundManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: PER_ROLE_SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
        roles: [nextAppRole({ id: 'frontend', dir: 'apps/frontend' })],
      },
      project: BASE_PROJECT,
    }).project;

    const single = boundManagedApplicationRelease({
      application: {
        id: 'app',
        entrypoint: 'dist/index.js',
        inputs: ['src/**'],
        outputs: ['dist'],
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
      },
      project: BASE_PROJECT,
      readiness: READINESS,
    }).project;

    /*
     * Per-role components describe the roles of a managed application. A project that strips the
     * application (a consumer replacing componentCommands with a custom graph) and keeps them is
     * refused by name; nothing it declared is dropped in silence.
     */
    const { managedApplicationRuntime: _omitRuntime, ...customBase } = perRole;
    const custom = {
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
    };
    /* The refusal opens with its stable code, which a caller matches instead of the prose. */
    expect(() => boundReleaseProject(custom)).toThrow(
      'managed-application-components-without-runtime: managedApplicationComponents describe the roles of a managed application, and this project declares none (managedApplicationRuntime); remove managedApplicationComponents or declare the application',
    );
    const { managedApplicationComponents: _omitComponents, ...customProject } = custom;
    expect(
      boundReleaseProject(customProject).managedApplicationComponents,
    ).toBeUndefined();

    expect(() =>
      boundReleaseProject({
        ...perRole,
        componentCommands: undefined,
      }),
    ).toThrow(/managed-application-runtime build is required: frontend-build/);

    expect(() =>
      boundReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [{ id: 'frontend', gates: ['backend-check'] }],
        },
      }),
    ).toThrow(/per-role gate backend-check does not belong to role frontend/);

    expect(() =>
      boundReleaseProject({
        ...perRole,
        managedApplicationRuntime: perRole.managedApplicationRuntime
          ? { ...perRole.managedApplicationRuntime, roles: [] }
          : undefined,
      }),
    ).toThrow(/per-role components require declared roles/);

    expect(() =>
      boundReleaseProject({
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
      boundReleaseProject({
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
      boundReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [{ id: 'ghost', gates: [] }],
        },
      }),
    ).toThrow(/per-role component is missing for role: frontend/);

    expect(() =>
      boundReleaseProject({
        ...perRole,
        managedApplicationComponents: {
          model: 'per-role',
          roles: [{ id: 'frontend', gates: ['frontend-check', 'frontend-check'] }],
        },
      }),
    ).toThrow(/per-role gate is duplicated for frontend: frontend-check/);

    expect(() =>
      boundReleaseProject({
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
      boundReleaseProject({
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
      boundReleaseProject({
        ...single,
        componentCommands: {
          gates: remainingSingleGates,
          builds: single.componentCommands?.builds ?? {},
        },
      }),
    ).toThrow(/managed-application-runtime gate is required: app-test/);
  });
});
