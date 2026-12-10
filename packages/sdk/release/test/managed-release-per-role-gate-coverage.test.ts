import { describe, expect, test } from 'bun:test';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import type { ComponentGraph } from '../src/plan/component-plan.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';

const SCRIPTS = { check: 'check', test: 'test' };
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
const GATE_LIMITS = { memoryMb: 3_072, cpuPercent: 300 };
const APPLICATION_LIMITS = { memoryMb: 512, cpuPercent: 100 };

type Application = BoundManagedApplicationReleaseInput['application'];

function release(application: Partial<Application>) {
  return boundManagedApplicationRelease({
    application: {
      id: 'app',
      scripts: SCRIPTS,
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      runtime: SYSTEMD,
      roles: [nextAppRole({ id: 'web' })],
      ...application,
    },
    project: PROJECT,
  });
}

function deployConfig(
  made: ReturnType<typeof boundManagedApplicationRelease>,
  componentGraph: ComponentGraph = made.componentGraph,
) {
  return defineReleaseDeployConfig({
    project: made.project,
    projectRoot: '/srv/checkout',
    artifactRoot: '/srv/checkout/.release-artifacts',
    runnerEntrypoint: '/srv/checkout/scripts/release/runner.ts',
    componentGraph,
  });
}

describe('per-role gates beside a graph the project writes itself', () => {
  test('a hand-written graph without the application gates releases them as universal gates', () => {
    const made = release({
      roles: [
        bunApiRole({ id: 'api', dir: 'apps/api' }),
        nextAppRole({ id: 'web', dir: 'apps/web' }),
      ],
    });
    // The project's own graph file, written before the application gates ran in per-role mode.
    const handWritten: ComponentGraph = { ...made.componentGraph, universalGates: [] };
    const config = deployConfig(made, handWritten);
    expect(config.componentGraph?.universalGates).toEqual(['app-check', 'app-test']);

    // A graph that already names an application gate on a component keeps it there.
    const onComponent: ComponentGraph = {
      ...made.componentGraph,
      universalGates: [],
      components: made.componentGraph.components.map((component) =>
        component.id === 'api'
          ? { ...component, gates: [...component.gates, 'app-test'] }
          : component,
      ),
    };
    expect(deployConfig(made, onComponent).componentGraph?.universalGates).toEqual([
      'app-check',
    ]);
  });
});

describe('a role gate merged into the application gate keeps its limits', () => {
  test('application limits win, role limits fill in, and two different limits are refused', () => {
    const roleLimited = nextAppRole({
      id: 'web',
      resourceLimits: { gates: GATE_LIMITS },
    });

    const applicationOnly = release({ resourceLimits: { gates: APPLICATION_LIMITS } });
    expect(
      applicationOnly.project.componentCommands?.gates['app-check']?.buildResourceLimits,
    ).toEqual(APPLICATION_LIMITS);

    const roleOnly = release({ roles: [roleLimited] });
    expect(
      roleOnly.project.componentCommands?.gates['app-check']?.buildResourceLimits,
    ).toEqual(GATE_LIMITS);
    expect(
      roleOnly.project.componentCommands?.gates['app-test']?.buildResourceLimits,
    ).toEqual(GATE_LIMITS);

    const same = release({
      roles: [
        nextAppRole({
          id: 'web',
          resourceLimits: { gates: APPLICATION_LIMITS },
        }),
      ],
      resourceLimits: { gates: APPLICATION_LIMITS },
    });
    expect(
      same.project.componentCommands?.gates['app-check']?.buildResourceLimits,
    ).toEqual(APPLICATION_LIMITS);

    expect(() =>
      release({ roles: [roleLimited], resourceLimits: { gates: APPLICATION_LIMITS } }),
    ).toThrow(
      /role web gate web-check runs as the application gate app-check, and its gate limits .*3072.* differ from .*512.* declared by the application \(resourceLimits\.gates\); declare the gate limit once, on the application \(resourceLimits\.gates\)/,
    );
  });
});

describe('one command runs under one gate id', () => {
  test('a universal gate that runs the application test is refused with both ids', () => {
    const made = release({ universalGates: [{ id: 'tests', script: 'test' }] });
    expect(() => deployConfig(made)).toThrow(
      'Component gates app-test and tests run the same command (bun run test in .), so a release would do that work twice: keep one of them and remove the other',
    );

    // The same script on the other side of the release is a different run, not a duplicate.
    const otherSide = release({
      universalGates: [{ id: 'tests', script: 'test', execution: 'source' }],
    });
    expect(() => deployConfig(otherSide)).not.toThrow();
  });
});

describe('a role may declare no gates of its own', () => {
  test('scripts with only build leave the role without gates while the application gates run', () => {
    const made = release({
      roles: [
        nextAppRole({
          id: 'web',
          dir: 'apps/web',
          scripts: { build: 'build' },
        }),
      ],
    });
    expect(made.project.managedApplicationComponents).toEqual({
      model: 'per-role',
      roles: [{ id: 'web', gates: [] }],
    });
    expect(Object.keys(made.project.componentCommands?.gates ?? {}).sort()).toEqual([
      'app-check',
      'app-test',
    ]);
    expect(made.componentGraph.components[0]?.gates).toEqual([]);
    expect(
      JSON.parse(explainReleaseProject(made.project)).managedApplicationComponents,
    ).toEqual({ model: 'per-role', roles: [{ id: 'web', gates: [] }] });
  });
});

describe('two roles that run as one application gate', () => {
  test('two roles merged into one application gate with different limits are refused, naming both', () => {
    expect(() =>
      release({
        roles: [
          bunApiRole({
            id: 'api',
            resourceLimits: { gates: APPLICATION_LIMITS },
          }),
          nextAppRole({ id: 'web', resourceLimits: { gates: GATE_LIMITS } }),
        ],
      }),
    ).toThrow(
      /role web gate web-check runs as the application gate app-check, and its gate limits .*3072.* differ from .*512.* declared by role api; declare the gate limit once, on the application \(resourceLimits\.gates\)/,
    );
  });

  test('two roles in one package that run the same check are refused with both ids', () => {
    const made = release({
      roles: [
        bunApiRole({ id: 'api', dir: 'apps/shared' }),
        nextAppRole({ id: 'web', dir: 'apps/shared' }),
      ],
    });
    expect(() => deployConfig(made)).toThrow(
      'Component gates api-check and web-check run the same command (bun run check in apps/shared), so a release would do that work twice: keep one of them and remove the other',
    );
  });
});
