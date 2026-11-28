import { defineReleaseProject } from '../src/contract/project.ts';
import type { ProductionRuntimeManifestDeclaration } from '../src/contract/runtime-manifest.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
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
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: {
      ...fixture.project.processSupervisor,
      runtimeBindings: {
        kind: 'systemd',
        processes: { 'fixture-api': { unit: 'fixture-maintenance.service' } },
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
          kind: 'pm2',
          id: 'api',
          processName: 'fixture-api',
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
