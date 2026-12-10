import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import type { DeploymentProfile } from '../src/contract/observation.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * `resolveDeploymentStart` answers what a deployment launches, and has its own tests. The
 * two places that turn the answer into a running process did not: the runtime generation
 * PM2 and systemd read their argv from, and the unit systemd boots. A branch there that kept
 * the launcher in front of a declared command, or dropped it from the built bytes, would
 * start development wrong or production wrong while every resolver test stayed green.
 */

const DECLARED = { executable: '/usr/bin/bun', args: ['run', 'dev'] };
const LAUNCHER = '/opt/fixture/bin/bun';
const BUILT_BYTES_PROFILES: readonly DeploymentProfile[] = ['production', 'preview'];

async function projectFor(profile: DeploymentProfile) {
  const fixture = await createReleaseFixture();
  const environment = profile === 'preview' ? 'preview-run-1' : profile;
  const project = boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: LAUNCHER,
            args: ['--smol'],
            user: 'fixture',
            group: 'fixture',
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment },
    deployment: {
      deploymentId: 'primary',
      environment,
      profile,
      /* Production may not declare one at all: it changes only through release authority. */
      ...(profile === 'production'
        ? {}
        : {
            run: {
              primaryCommandId: 'dev',
              commands: [{ id: 'dev', ...DECLARED, readiness: { kind: 'none' } }],
            },
          }),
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
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: { app: 'fixture', process: 'api', log: { kind: 'journal' } },
        },
      ],
    },
  });
  return { fixture, project };
}

function generationOf(
  project: ReleaseProject,
  fixture: { sha: string; runtimeRoot: string },
) {
  const releaseRoot = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  const context: ReleaseProcessContext = {
    project,
    sha: fixture.sha,
    releaseRoot,
    stateRoot: path.join(fixture.runtimeRoot, 'state'),
    currentLink: path.join(fixture.runtimeRoot, 'current'),
  };
  return { boot: createRuntimeGeneration(context, 'fixture-api').boot, releaseRoot };
}

function execStart(
  project: ReleaseProject,
  fixture: { sha: string },
): string | undefined {
  const unit = createRevisionBoundSystemdUnits({
    issuedPorts: undefined,
    project,
    releaseSha: fixture.sha,
  })[0];
  if (!unit) throw new Error('the managed unit was not rendered');
  return unit.contents.split('\n').find((line) => line.startsWith('ExecStart='));
}

describe('a development deployment starts the command it declared', () => {
  test('development: the generation and the unit run the declared command, without the launcher', async () => {
    const { fixture, project } = await projectFor('development');
    const { boot } = generationOf(project, fixture);
    expect(boot.executable).toBe(DECLARED.executable);
    expect(boot.args).toEqual(DECLARED.args);
    expect(boot.interpreter).toBeUndefined();
    expect(execStart(project, fixture)).toBe('ExecStart="/usr/bin/bun" "run" "dev"');
  });

  for (const profile of BUILT_BYTES_PROFILES)
    test(`${profile}: the declared command is never run; the launcher runs the built bytes`, async () => {
      const { fixture, project } = await projectFor(profile);
      const { boot, releaseRoot } = generationOf(project, fixture);
      expect(boot.executable).not.toBe(DECLARED.executable);
      expect(boot.executable.startsWith(releaseRoot)).toBe(true);
      expect(boot.interpreter).toBe(LAUNCHER);
      expect(boot.args).toContain('--smol');
      const line = execStart(project, fixture);
      expect(line).toContain(LAUNCHER);
      expect(line).not.toContain('"run" "dev"');
    });
});
