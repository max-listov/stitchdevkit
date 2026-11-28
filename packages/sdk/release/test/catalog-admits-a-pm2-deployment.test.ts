import { describe, expect, test } from 'bun:test';
import { createPm2Supervisor } from '../src/adapters/pm2.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import type {
  ProductionRuntimeManifestDeclaration,
  ProductionRuntimeTarget,
} from '../src/contract/runtime-manifest.ts';
import { createReleaseFixture } from './project-fixture.ts';

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

function dockerTarget(): ProductionRuntimeTarget {
  return {
    kind: 'docker',
    id: 'sidecar',
    containerName: 'sample-sidecar',
    lifecycle: 'continuous',
    criticality: 'non-critical',
    probes: [],
    resourceBudget: { memoryMb: 128, cpuPercent: 10 },
  };
}

function pm2Target(id: string, processName: string): ProductionRuntimeTarget {
  return {
    kind: 'pm2',
    id,
    processName,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 512, cpuPercent: 50 },
  };
}

async function projectWith(targets: readonly ProductionRuntimeTarget[]) {
  const fixture = await createReleaseFixture();
  return () =>
    defineReleaseProject({
      ...fixture.project,
      processSupervisor: createPm2Supervisor({}),
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      hostApps: { enabled: true },
      runtimeManifest: { policy: productionPolicy, targets: [...targets] },
    });
}

/**
 * The catalog is the node's inventory of what it owns, and a deployment under
 * PM2 is owned.
 *
 * Registration demanded that *every* target be systemd — the older design, where
 * the adapter was a property of the whole host. `host-apps/operator.ts` says in its own
 * words that the design moved: "A deployment's adapter follows its own target
 * instead", observed through a bounded, catalog-authorized observer asked about
 * one declared process name. Discovery is still refused; declaring a target is
 * not discovery.
 *
 * The check outlived the design it belonged to. Three consumers in one day each
 * wrote the refusal into their own repository as a principle — one of them
 * quoting the refusal message verbatim — while the operator surface had already
 * been built to project a PM2 row beside the systemd ones, with an honest
 * `unsupported` for every proof only a cgroup can give.
 */
describe('the node catalog admits a deployment it hosts but does not supervise', () => {
  test('a pm2 target registers without a systemd unit anywhere', async () => {
    const define = await projectWith([pm2Target('backend', 'fixture-api')]);

    const project = define();

    expect(project.hostApps?.enabled).toBe(true);
    expect(project.runtimeManifest?.targets.map((target) => target.kind)).toEqual([
      'pm2',
    ]);
  });

  /* A systemd target still owes its operator metadata: the surface reads it. */
  test('a systemd target without operator metadata is still refused', async () => {
    const define = await projectWith([
      pm2Target('backend', 'fixture-api'),
      {
        kind: 'systemd',
        id: 'worker',
        unit: 'sample-worker.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 25 },
      },
    ]);

    expect(define).toThrow('host-apps-target-not-admissible: worker (systemd)');
  });

  /**
   * Neither systemd nor pm2 is refused by name rather than admitted into an
   * inventory nothing can answer for: the surface has a designed projection for
   * a PM2 row and none for a container.
   */
  test('a kind the node has no adapter for is refused by name', async () => {
    const define = await projectWith([dockerTarget()]);

    expect(define).toThrow('sidecar (docker)');
  });

  /* The refusal names every inadmissible target, not the first one it meets. */
  test('the refusal lists all of them', async () => {
    const define = await projectWith([
      dockerTarget(),
      {
        kind: 'systemd',
        id: 'worker',
        unit: 'sample-worker.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 25 },
      },
    ]);

    expect(define).toThrow('sidecar (docker), worker (systemd)');
  });
});
