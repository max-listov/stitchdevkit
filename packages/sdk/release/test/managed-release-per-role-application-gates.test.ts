import { describe, expect, test } from 'bun:test';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
  boundReleaseProject,
} from './fixtures/bound-release-project.ts';

const SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle' };
const SYSTEMD: BoundManagedApplicationReleaseInput['application']['runtime'] = {
  runtimeRoot: '/srv/app',
  environmentFile: '/etc/app/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'app',
  group: 'app',
};
const PROJECT: BoundManagedApplicationReleaseInput['project'] = {
  branch: 'main',
  sshHost: 'prod.example.invalid',
  repositoryRoot: '/srv/app/repo.git',
  stateDirectories: ['logs', 'runtime'],
  runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
};
const APPLICATION_GATES = ['app-check', 'app-lifecycle', 'app-test'];

function twoRoleRelease() {
  return boundManagedApplicationRelease({
    application: {
      id: 'app',
      scripts: SCRIPTS,
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      runtime: SYSTEMD,
      roles: [
        bunApiRole({
          id: 'api',
          dir: 'apps/api',
          portEnvironmentName: 'API_PORT',
        }),
        nextAppRole({
          id: 'web',
          dir: 'apps/web',
          portEnvironmentName: 'PORT',
        }),
      ],
    },
    project: PROJECT,
  });
}

function plannedGates(
  release: ReturnType<typeof boundManagedApplicationRelease>,
  changedPaths: string[],
): string[] {
  const commands = release.project.componentCommands;
  if (!commands) throw new Error('a managed application declares its commands');
  return planComponentRelease({
    graph: release.componentGraph,
    gateDefinitions: commands.gates,
    buildDefinitions: commands.builds,
    changedPaths,
  }).gates;
}

function deployConfig(
  project: ReturnType<typeof boundManagedApplicationRelease>['project'],
  componentGraph: ReturnType<typeof boundManagedApplicationRelease>['componentGraph'],
) {
  return defineReleaseDeployConfig({
    project,
    projectRoot: '/srv/checkout',
    artifactRoot: '/srv/checkout/.release-artifacts',
    runnerEntrypoint: '/srv/checkout/scripts/release/runner.ts',
    componentGraph,
  });
}

describe('per-role managed application runs the application gates it declares', () => {
  test('check, test and lifecycle run once in every plan that is not no-op, beside the gates of the roles it selects', () => {
    const release = twoRoleRelease();
    const gates = release.project.componentCommands?.gates ?? {};
    for (const kind of ['check', 'test', 'lifecycle']) {
      expect(gates[`app-${kind}`]).toMatchObject({ args: ['run', kind], cwd: '.' });
    }
    expect(release.componentGraph.universalGates).toEqual(APPLICATION_GATES);
    expect(plannedGates(release, ['apps/api/src/index.ts']).sort()).toEqual(
      ['api-check', 'api-test', ...APPLICATION_GATES].sort(),
    );
    expect(plannedGates(release, ['apps/web/app/page.tsx']).sort()).toEqual(
      [...APPLICATION_GATES, 'web-check', 'web-test'].sort(),
    );
    expect(release.project.componentCommands?.builds['app-build']).toBeUndefined();
    expect(() => deployConfig(release.project, release.componentGraph)).not.toThrow();
  });

  test('a role gate that is the application gate runs once, as the application gate', () => {
    const release = boundManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: SCRIPTS,
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: SYSTEMD,
        roles: [nextAppRole({ id: 'frontend' })],
      },
      project: PROJECT,
    });
    const gates = release.project.componentCommands?.gates ?? {};
    expect(Object.keys(gates).sort()).toEqual(APPLICATION_GATES);
    const commandLines = Object.values(gates).map((gate) =>
      JSON.stringify([gate.executable, gate.args, gate.cwd]),
    );
    expect(new Set(commandLines).size).toBe(commandLines.length);
    expect(release.componentGraph.components[0]?.gates).toEqual([]);
    expect(release.project.managedApplicationComponents).toEqual({
      model: 'per-role',
      roles: [{ id: 'frontend', gates: [] }],
    });
    expect(Object.keys(release.project.componentCommands?.builds ?? {})).toEqual([
      'frontend-build',
    ]);
    expect(plannedGates(release, ['src/app/page.tsx']).sort()).toEqual(APPLICATION_GATES);
  });

  test('a declaration whose release would skip the declared application gates is refused with the gate it misses', () => {
    const release = twoRoleRelease();
    const { 'app-lifecycle': _lifecycle, ...withoutLifecycle } =
      release.project.componentCommands?.gates ?? {};
    expect(() =>
      boundReleaseProject({
        ...release.project,
        componentCommands: {
          gates: withoutLifecycle,
          builds: release.project.componentCommands?.builds ?? {},
        },
      }),
    ).toThrow(/managed-application-runtime gate is required: app-lifecycle/);

    const extraGate = release.project.componentCommands?.gates['app-check'];
    if (!extraGate) throw new Error('the application declares app-check');
    expect(() =>
      deployConfig(
        boundReleaseProject({
          ...release.project,
          componentCommands: {
            gates: {
              ...(release.project.componentCommands?.gates ?? {}),
              'changelog-check': { ...extraGate, args: ['run', 'check:changelog'] },
            },
            builds: release.project.componentCommands?.builds ?? {},
          },
        }),
        release.componentGraph,
      ),
    ).toThrow(
      'Component gate changelog-check is declared but no component or universal gate reaches it, so no release would run it: add changelog-check to componentGraph.universalGates or to the gates of the component it checks, or remove it from componentCommands.gates',
    );

    expect(() =>
      deployConfig(release.project, {
        ...release.componentGraph,
        components: release.componentGraph.components.map((component) =>
          component.id === 'web' ? { ...component, builds: [] } : component,
        ),
      }),
    ).toThrow(/Component build web-build is declared but no component builds it/);
  });

  test('a universal gate cannot take the id of an application gate in per-role mode', () => {
    expect(() =>
      boundManagedApplicationRelease({
        application: {
          id: 'app',
          scripts: SCRIPTS,
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: SYSTEMD,
          universalGates: [{ id: 'app-lifecycle', script: 'lifecycle' }],
          roles: [nextAppRole({ id: 'frontend' })],
        },
        project: PROJECT,
      }),
    ).toThrow(
      /universal gate app-lifecycle collides with a derived managed application gate/,
    );
  });
});
