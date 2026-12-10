import { createSystemdSupervisor } from '../../src/adapters/systemd.ts';
import type { ProductionRuntimeManifestDeclaration } from '../../src/contract/runtime-manifest.ts';
import type { createReleaseFixture } from '../project-fixture.ts';
import { boundReleaseProject } from './bound-release-project.ts';

/*
 * The release fixture's project with its processes under systemd as a declared account, for the
 * tests of what the engine makes of their runtime state.
 */

/** A continuous systemd target of the runtime manifest, for the process `id` run by `unit`. */
function systemdTarget(
  id: string,
  unit: string,
): ProductionRuntimeManifestDeclaration['targets'][number] {
  return {
    id,
    kind: 'systemd',
    unit,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
  };
}

export async function createSystemdRuntimeStateProject(input: {
  fixture: Awaited<ReturnType<typeof createReleaseFixture>>;
  output: string;
  runtimeStatePaths: string[];
  user: string;
  group: string;
  /** A second process of the release, under its own account, with its own runtime state. */
  worker?: { user: string; group: string; runtimeStatePaths: string[] };
}) {
  const fixtureProcess = input.fixture.project.processes.at(0);
  if (!fixtureProcess) throw new Error('Fixture process is required');
  return boundReleaseProject({
    ...input.fixture.project,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        [fixtureProcess.name]: {
          unit: 'fixture-web.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: input.user,
            group: input.group,
            probe: { kind: 'application-state', timeoutMs: 5_000 },
          },
        },
        ...(input.worker
          ? {
              'fixture-worker': {
                unit: 'fixture-worker.service',
                boot: {
                  launcher: '/usr/bin/bun',
                  user: input.worker.user,
                  group: input.worker.group,
                  probe: { kind: 'application-state', timeoutMs: 5_000 },
                },
              },
            }
          : {}),
      },
    }),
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
        systemdTarget(fixtureProcess.name, 'fixture-web.service'),
        ...(input.worker
          ? [systemdTarget('fixture-worker', 'fixture-worker.service')]
          : []),
      ],
      routes: [],
    },
    processes: [
      {
        ...fixtureProcess,
        cwd: 'packages/frontend',
        executable: `${input.output}/server.js`,
        outputs: [input.output],
        runtimeStatePaths: input.runtimeStatePaths,
      },
      ...(input.worker
        ? [
            {
              ...fixtureProcess,
              name: 'fixture-worker',
              cwd: 'packages/frontend',
              executable: `${input.output}/server.js`,
              outputs: [input.output],
              runtimeStatePaths: input.worker.runtimeStatePaths,
              logs: {
                out: 'logs/worker-out.log',
                error: 'logs/worker-error.log',
                combined: 'logs/worker-combined.log',
              },
            },
          ]
        : []),
    ],
  });
}
