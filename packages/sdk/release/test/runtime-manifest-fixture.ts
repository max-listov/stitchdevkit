import type { ProductionRuntimeManifestDeclaration } from '../src/contract/runtime-manifest.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

/**
 * A release fixture that publishes desired state, with a probe the test owns.
 *
 * Two test files need the same shape — the registry's own behaviour, and what
 * happens to the conveyor when a verification fails — so it lives beside them
 * rather than being copied into the second one.
 */
export async function manifestReleaseFixture(
  probeVerify: () => Promise<void> = async () => {},
) {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    processSupervisor: {
      ...fixture.project.processSupervisor,
      runtimeBindings: {
        kind: 'systemd',
        processes: { 'fixture-api': { unit: 'fixture-api.service' } },
        schedules: {
          'fixture-maintenance': {
            unit: 'fixture-maintenance.service',
            launcher: '/usr/local/bin/bun',
            launcherArgs: [],
            entrypoint: 'build-output',
            args: [],
            cwd: '.',
            user: 'root',
            group: 'root',
            memoryMb: 128,
            cpuPercent: 20,
            nodeSockets: [],
            nodeDirectories: [],
            run: {
              schedule: { calendar: 'daily', catchUp: true },
              timeoutMs: 60_000,
              verify: 'none',
            },
          },
        },
      } satisfies NonNullable<
        (typeof fixture.project.processSupervisor)['runtimeBindings']
      >,
    },
    observation: {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    },
    probes: [
      {
        id: 'health',
        phase: 'post-activation',
        async verify() {
          await probeVerify();
          return undefined;
        },
      },
    ],
    runtimeManifest: {
      policy: productionPolicy,
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 512, cpuPercent: 80 },
        },
        {
          kind: 'systemd',
          id: 'maintenance',
          unit: 'fixture-maintenance.service',
          lifecycle: 'scheduled',
          criticality: 'non-critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 128, cpuPercent: 20 },
          operator: { app: 'fixture', process: 'fixture-maintenance' },
        },
        {
          kind: 'docker',
          id: 'worker',
          containerName: 'fixture-worker',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        },
      ],
    },
  });
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    plan: { ...fixture.options.plan, probes: ['health'] },
    processMode: 'supervisor',
  });
  return { ...fixture, project, options };
}
