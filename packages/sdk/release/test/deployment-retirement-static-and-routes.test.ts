import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { runDeploymentRetireCli } from '../src/deployment/retire-cli.ts';
import {
  type DeploymentRetirementDriver,
  deploymentRetirementFile,
  readDeploymentRetirement,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { sweepExpiredDeployments } from '../src/engine/stages/cleanup/deployments.ts';
import { readHostAppsCatalog } from '../src/host-apps/catalog.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
} from '../src/host-apps/contract.ts';
import { prepareRouteCheckpoint } from '../src/node/route/predecessor.ts';
import {
  readNodeRouteRegistry,
  recordNodeRouteGroup,
} from '../src/node/route/registry.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const SITE_OLD: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-site',
  deploymentId: 'primary',
  environment: 'production',
};

const SITE_NEW: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-com',
  deploymentId: 'primary',
  environment: 'production',
};

const NEIGHBOUR: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'neighbour-site',
  deploymentId: 'primary',
  environment: 'production',
};

const DIGEST = 'b'.repeat(64);

async function createStaticRetirementFixture(
  targets: HostAppsCatalog['deployments'][number]['targets'],
) {
  const root = await tempRoot('devkit-retire-static-');
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const profileFile = path.join(root, 'profile.json');
  const runtimeRoot = path.join(root, 'srv', 'example-site');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'test',
      stateRoot,
    }),
  );
  await writeFile(
    catalogFile,
    JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: SITE_OLD,
            runtimeRoot,
            targets,
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-12-06T08:00:00.000Z',
          },
        ],
      }),
    ),
  );
  const driver = await createInstalledDeploymentRetirementDriver({
    profileFile,
    stateRoot,
    catalogFile,
    capture: async () => {
      throw new Error('static deployment has no supervised process commands');
    },
  });
  return { root, stateRoot, catalogFile, profileFile, runtimeRoot, driver };
}

async function seedRoute(
  stateRoot: string,
  identity: ReleaseObservationIdentity,
  domain: string,
  file: string,
) {
  await recordNodeRouteGroup({
    stateRoot,
    fragments: [
      {
        schema: 'node-route-fragment/v1',
        identity,
        routeId: 'site',
        domains: [domain],
        exposure: 'public',
        bindAddress: '0.0.0.0',
        listeners: [{ port: 443, tls: true }],
        upstream: 'file:///srv/example-site/current/dist',
        file,
        sha256: DIGEST,
        certificate: null,
      },
    ],
  });
}

describe('static target retirement and route registry cleanup', () => {
  test('installed retirement driver retires static targets completely and resumes prior stopped-at-processes records', async () => {
    const f = await createStaticRetirementFixture([
      {
        kind: 'static',
        id: 'site',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
      },
    ]);
    await seedRoute(
      f.stateRoot,
      SITE_OLD,
      'example.invalid',
      path.join(f.root, 'nginx', 'example-site.conf'),
    );

    const code = await runDeploymentRetireCli({
      args: [
        '--project',
        SITE_OLD.projectId,
        '--deployment',
        SITE_OLD.deploymentId,
        '--environment',
        SITE_OLD.environment,
        '--reason',
        'Migrated static site',
        '--remove-data',
        'no',
      ],
      stateRoot: f.stateRoot,
      driver: f.driver,
      write: () => {},
    });
    expect(code).toBe(0);
    expect((await readHostAppsCatalog(f.catalogFile)).deployments).toHaveLength(0);
    expect((await readNodeRouteRegistry(f.stateRoot)).routes).toHaveLength(0);
    expect(await readDeploymentRetirement(f.stateRoot, SITE_OLD)).toMatchObject({
      stoppedAt: null,
      completed: ['route', 'processes', 'units', 'reservation', 'catalog'],
      dataRemoved: false,
    });

    // Simulate a pre-fix partial retirement stuck at processes with completed: ['route'] and an orphaned route entry.
    const resumedFixture = await createStaticRetirementFixture([
      {
        kind: 'static',
        id: 'site',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
      },
    ]);
    await seedRoute(
      resumedFixture.stateRoot,
      SITE_OLD,
      'example.invalid',
      path.join(resumedFixture.root, 'nginx', 'example-site.conf'),
    );
    const retirementPath = deploymentRetirementFile(resumedFixture.stateRoot, SITE_OLD);
    await mkdir(path.dirname(retirementPath), { recursive: true });
    await writeFile(
      retirementPath,
      JSON.stringify({
        schema: 'deployment-retirement/v1',
        revision: 0,
        identity: SITE_OLD,
        reason: 'Migrated static site',
        startedAt: '2026-12-06T08:00:00.000Z',
        completed: ['route'],
        stoppedAt: 'processes',
        detail:
          'deployment-retire-stop-unsupported: static target site is not supervised by this node',
        releasedPorts: [],
        dataRemoved: false,
        completedAt: null,
      }),
    );

    const resumedCode = await runDeploymentRetireCli({
      args: [
        '--project',
        SITE_OLD.projectId,
        '--deployment',
        SITE_OLD.deploymentId,
        '--environment',
        SITE_OLD.environment,
        '--reason',
        'Resume static site retirement',
      ],
      stateRoot: resumedFixture.stateRoot,
      driver: resumedFixture.driver,
      write: () => {},
    });
    expect(resumedCode).toBe(0);
    expect(
      (await readHostAppsCatalog(resumedFixture.catalogFile)).deployments,
    ).toHaveLength(0);
    expect((await readNodeRouteRegistry(resumedFixture.stateRoot)).routes).toHaveLength(
      0,
    );
  });

  test('negative control: unsupported docker targets still fail closed with deployment-retire-stop-unsupported', async () => {
    const f = await createStaticRetirementFixture([
      {
        kind: 'docker',
        id: 'worker',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 100 },
        containerName: 'example-worker',
      },
    ]);
    const record = await retireDeployment({
      stateRoot: f.stateRoot,
      identity: SITE_OLD,
      reason: 'Unsupported docker target',
      driver: f.driver,
    });
    expect(record.stoppedAt).toBe('processes');
    expect(record.detail).toContain('deployment-retire-stop-unsupported');
    expect(record.detail).toContain('docker');
  });

  test('no-profile cleanup fallback retires static-only previews while refusing supervised pm2 targets', async () => {
    const runPreviewSweep = async (
      targets: HostAppsCatalog['deployments'][number]['targets'],
    ) => {
      const fixture = await createReleaseFixture({ retainedReleases: 2 });
      const root = await tempRoot('devkit-cleanup-static-fallback-');
      const stateRoot = path.join(root, 'node-state');
      const catalogFile = path.join(stateRoot, 'catalog.json');
      const previewIdentity: ReleaseObservationIdentity = {
        schemaVersion: 1,
        projectId: fixture.options.project.id,
        deploymentId: 'pr-7',
        environment: 'preview',
      };
      await mkdir(stateRoot, { recursive: true });
      await writeFile(
        catalogFile,
        JSON.stringify(
          HostAppsCatalogSchema.parse({
            schema: 'host-apps-catalog/v1',
            revision: 1,
            deployments: [
              {
                identity: previewIdentity,
                runtimeRoot: path.join(root, 'srv', 'example-site-pr-7'),
                targets,
                routes: [],
                releases: [],
                ownedSystemdTargets: [],
                registeredAt: '2026-12-06T08:00:00.000Z',
              },
            ],
          }),
        ),
      );
      await reserveFixtureDeploymentPort({
        stateRoot,
        identity: previewIdentity,
        variable: 'PORT',
        profile: 'preview',
        ttlMs: 60_000,
        now: () => new Date('2026-12-06T06:00:00.000Z'),
        range: { from: 43_000, to: 43_010 },
      });
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: {
          ...fixture.options.project,
          deployment: { deploymentId: 'primary', environment: 'production' },
        },
        nodeStateRoot: stateRoot,
        nodeProfileFile: path.join(root, 'missing-profile.json'),
      });
      await sweepExpiredDeployments(options, {
        now: () => new Date('2026-12-06T08:00:00.000Z'),
      });
      return {
        receipt: await readDeploymentRetirement(stateRoot, previewIdentity),
        catalog: await readHostAppsCatalog(catalogFile),
      };
    };

    const staticResult = await runPreviewSweep([
      {
        kind: 'static',
        id: 'site',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
      },
    ]);
    expect(staticResult.receipt?.stoppedAt).toBeNull();
    expect(staticResult.catalog.deployments).toHaveLength(0);

    const systemdResult = await runPreviewSweep([
      {
        kind: 'systemd',
        id: 'api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 100 },
        unit: 'example-api.service',
      },
    ]);
    expect(systemdResult.receipt?.stoppedAt).toBe('processes');
    expect(systemdResult.receipt?.detail).toContain('deployment-retire-profile-missing');
  });

  test('forgets routes.json inside step route so a failure at processes never blocks the domain with domain-ownership-undeclared', async () => {
    const root = await tempRoot('devkit-retire-route-forget-');
    const includeRoot = path.join(root, 'nginx');
    await mkdir(includeRoot, { recursive: true });
    await seedRoute(
      root,
      SITE_OLD,
      'example.invalid',
      path.join(includeRoot, 'example-site.conf'),
    );
    await seedRoute(
      root,
      NEIGHBOUR,
      'neighbour.invalid',
      path.join(includeRoot, 'neighbour.conf'),
    );

    const failingProcessesDriver: DeploymentRetirementDriver = {
      removeRoute: async () => {},
      stopProcesses: async () => {
        throw new Error('simulated-processes-failure');
      },
      removeUnits: async () => {},
      unregister: async () => {},
    };
    const record = await retireDeployment({
      stateRoot: root,
      identity: SITE_OLD,
      reason: 'Partial retirement stops at processes',
      driver: failingProcessesDriver,
    });
    expect(record.stoppedAt).toBe('processes');
    expect(record.completed).toEqual(['route']);

    // SITE_OLD is already gone from routes.json while NEIGHBOUR survives untouched.
    const registry = await readNodeRouteRegistry(root);
    expect(registry.routes.map((entry) => entry.identity.projectId)).toEqual([
      NEIGHBOUR.projectId,
    ]);

    // A new deployment claiming example.invalid is NOT blocked with domain-ownership-undeclared.
    const prepared = await prepareRouteCheckpoint({
      file: path.join(includeRoot, 'example-com.conf'),
      includeRoot,
      identity: SITE_NEW,
      driver: {
        readFragment: async () => null,
        writeFragment: async () => {},
        removeFragment: async () => {},
        test: async () => ({ ok: true, message: 'ok' }),
        reload: async () => {},
        effectiveConfig: async () => ({ status: 'ok', text: '' }),
      },
      effectiveText: '',
      installedSha256: DIGEST,
      stateRoot: root,
      domains: ['example.invalid'],
      upstreams: ['file:///srv/example-com/current/dist'],
      domainAccepted: true,
    });
    expect('checkpoint' in prepared).toBe(true);
  });

  test('negative controls: failed removeRoute keeps routes.json, and corrupt routes.json fails closed on fresh and resumed runs', async () => {
    // 1. Failed removeRoute must NOT forget routes.json.
    const root = await tempRoot('devkit-retire-route-neg-');
    await seedRoute(
      root,
      SITE_OLD,
      'example.invalid',
      path.join(root, 'nginx', 'example-site.conf'),
    );
    const failedRoute = await retireDeployment({
      stateRoot: root,
      identity: SITE_OLD,
      reason: 'Route removal refused',
      driver: {
        removeRoute: async () => {
          throw new Error('nginx-reload-refused');
        },
        stopProcesses: async () => {},
        removeUnits: async () => {},
        unregister: async () => {},
      },
    });
    expect(failedRoute.stoppedAt).toBe('route');
    expect((await readNodeRouteRegistry(root)).routes).toHaveLength(1);

    // 2. Corrupt routes.json stops fresh retirement at stoppedAt: 'route'.
    const corruptFresh = await tempRoot('devkit-retire-corrupt-fresh-');
    const corruptRoutesFile = path.join(corruptFresh, 'runtime', 'routes.json');
    await mkdir(path.dirname(corruptRoutesFile), { recursive: true });
    await writeFile(corruptRoutesFile, '{ not json');
    const stoppedFresh = await retireDeployment({
      stateRoot: corruptFresh,
      identity: SITE_OLD,
      reason: 'Corrupt route registry',
      driver: {
        removeRoute: async () => {},
        stopProcesses: async () => {},
        removeUnits: async () => {},
        unregister: async () => {},
      },
    });
    expect(stoppedFresh.stoppedAt).toBe('route');
    expect(stoppedFresh.detail).toContain('node-route-registry-corrupt');

    // 3. Corrupt routes.json during resume fails closed without removing 'route' from completed.
    const corruptResume = await tempRoot('devkit-retire-corrupt-resume-');
    const resumeRoutesFile = path.join(corruptResume, 'runtime', 'routes.json');
    await mkdir(path.dirname(resumeRoutesFile), { recursive: true });
    await writeFile(resumeRoutesFile, '{ not json');
    const resumeRecordFile = deploymentRetirementFile(corruptResume, SITE_OLD);
    await mkdir(path.dirname(resumeRecordFile), { recursive: true });
    await writeFile(
      resumeRecordFile,
      JSON.stringify({
        schema: 'deployment-retirement/v1',
        revision: 0,
        identity: SITE_OLD,
        reason: 'Resume with corrupt routes',
        startedAt: '2026-12-06T08:00:00.000Z',
        completed: ['route'],
        stoppedAt: 'processes',
        detail: 'prior stop',
        releasedPorts: [],
        dataRemoved: false,
        completedAt: null,
      }),
    );
    await expect(
      retireDeployment({
        stateRoot: corruptResume,
        identity: SITE_OLD,
        reason: 'Resume with corrupt routes',
        driver: {
          removeRoute: async () => {},
          stopProcesses: async () => {},
          removeUnits: async () => {},
          unregister: async () => {},
        },
      }),
    ).rejects.toThrow('node-route-registry-corrupt');
    const preserved = await readDeploymentRetirement(corruptResume, SITE_OLD);
    expect(preserved?.completed).toEqual(['route']);
  });
});
