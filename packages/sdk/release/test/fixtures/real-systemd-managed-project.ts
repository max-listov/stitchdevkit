import { realpath } from 'node:fs/promises';
import type { ReleaseProject } from '../../src/contract/project.ts';
import { planComponentRelease } from '../../src/plan/component-plan.ts';
import type { ComponentReleasePlan } from '../../src/plan/component-plan-contract.ts';
import { boundManagedApplicationRelease } from './bound-release-project.ts';

/** What the release-path runner knows of its deployment, handed over rather than imported. */
export interface ManagedReleasePathInput {
  role: string;
  unit: string;
  statePath: string;
  runtimeRoot: string;
  environmentFile: string;
  repositoryRoot: string;
  user: string;
  group: string;
  healthUrl: string;
  /** Omit `runtime.launcher` so the release uses the node runtime store. */
  nodeManagedLauncher?: boolean;
}

/**
 * The release-path deployment declared the way an application declares itself: through the
 * managed preset (`defineManagedApplicationRelease`), not a hand-made supervisor. What the preset
 * adds on top of a raw unit — its sandbox, its policy, its own journal namespace
 * (`LogNamespace=devkit-…`, with a journald instance and a drop-in of its own) — is then what the
 * release installs on the host's real systemd.
 */
export async function managedReleasePathProject(
  config: ManagedReleasePathInput,
): Promise<{ project: ReleaseProject; plan: ComponentReleasePlan }> {
  /* An absolute launcher every account may run; the runner's own may sit behind a home. */
  const launcher = config.nodeManagedLauncher
    ? undefined
    : await realpath(process.execPath);
  const managed = boundManagedApplicationRelease({
    application: {
      id: config.role,
      inputs: ['src', 'scripts', 'packages', 'package.json', 'bun.lock'],
      outputs: ['dist'],
      entrypoint: `dist/${config.role}.js`,
      runtimeStatePaths: [config.statePath],
      scripts: { check: 'check', test: 'check', lifecycle: 'check', build: 'build' },
      runtime: {
        runtimeRoot: config.runtimeRoot,
        environmentFile: config.environmentFile,
        unit: config.unit,
        ...(launcher !== undefined ? { launcher } : {}),
        user: config.user,
        group: config.group,
        probe: { kind: 'http', url: config.healthUrl, timeoutMs: 10_000 },
        /*
         * The role says itself when it serves, and its unit waits for that: the handshake through
         * the preset, from the declaration to `Type=notify` on the host.
         */
        handshake: { timeoutMs: 20_000 },
      },
      resourceBudget: { memoryMb: 256, cpuPercent: 100 },
      shutdown: { gracePeriodMs: 1_000, forceTimeoutMs: 1_000 },
    },
    project: {
      branch: 'main',
      sshHost: 'probe-host',
      repositoryRoot: config.repositoryRoot,
      stateDirectories: ['data', 'logs', 'runtime'],
      retainedReleases: 2,
      runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    },
  });
  const commands = managed.project.componentCommands;
  if (!commands) throw new Error('a managed application declares its commands');
  return {
    project: managed.project,
    plan: planComponentRelease({
      graph: managed.componentGraph,
      gateDefinitions: commands.gates,
      buildDefinitions: commands.builds,
      changedPaths: ['package.json'],
      forceFull: true,
    }),
  };
}
