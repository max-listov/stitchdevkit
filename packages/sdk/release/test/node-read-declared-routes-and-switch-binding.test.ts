import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { validateAgainstReaderJsonDocument } from '../src/contract/node-contract-evolution.ts';
import type { ReaderJsonDocument } from '../src/contract/node-contract-shape.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
} from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  HostAppsSnapshotV2Schema,
  HostAppsSnapshotV3Schema,
  hostAppsSnapshotV2,
  hostAppsSnapshotV3,
} from '../src/host-apps/snapshot-v2.ts';
import { readNodeAppsFromClient } from '../src/node/read/apps-logs-facade.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { readNodeRoutes } from '../src/node/route/routes-read.ts';
import { assembleNodeSnapshot } from '../src/node/snapshot/assemble.ts';
import { NODE_SNAPSHOT_SECTION_CONTRACTS } from '../src/node/snapshot/contract.ts';
import { CompatibleHostAppsSnapshotSchema } from '../src/read-only/read-only-host-apps-contract.ts';
import { CompatibleDeclaredNodeRouteSchema } from '../src/read-only/read-only-routes-contract.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { readNodeSwitchRoutes } from '../src/traffic-switch/node-routes.ts';
import { switchOwnerOf } from '../src/traffic-switch/service-name.ts';
import { writeSystemdScopeFixtureManifest } from './fixtures/host-apps-presentation.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const roots = temporaryRoots();
const FROZEN_APPS_SCHEMA_PATH = path.resolve(
  import.meta.dir,
  '../../../../contracts/node/apps.v1.reader.json',
);

const ReaderJsonDocumentParser: z.ZodType<ReaderJsonDocument> = z.lazy(() =>
  z.object({
    $schema: z.string().optional(),
    title: z.string().optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    const: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    enum: z.array(z.string()).optional(),
    'x-devkit-open-enum': z.array(z.string()).optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    pattern: z.string().optional(),
    properties: z.record(z.string(), ReaderJsonDocumentParser).optional(),
    required: z.array(z.string()).optional(),
    additionalProperties: z.union([z.boolean(), ReaderJsonDocumentParser]).optional(),
    items: ReaderJsonDocumentParser.optional(),
    anyOf: z.array(ReaderJsonDocumentParser).optional(),
  }),
);

const SHOP: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

const FOREIGN: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'foreign-app',
  deploymentId: 'primary',
  environment: 'production',
};

function makeSystemdTarget(input: {
  id: string;
  unit: string;
  probe:
    | { kind: 'http'; url: string; timeoutMs: number }
    | { kind: 'application-state'; timeoutMs: number }
    | { kind: 'process'; timeoutMs: number };
}): HostAppsCatalog['deployments'][number]['targets'][number] {
  return {
    id: input.id,
    kind: 'systemd',
    unit: input.unit,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 128, cpuPercent: 25 },
    operator: {
      app: 'shop',
      log: { kind: 'journal' },
      boot: {
        unitFragmentSha256: 'a'.repeat(64),
        executable: 'dist/server.js',
        cwd: '.',
        environmentFile: 'env/app.env',
        probe: input.probe,
      },
    },
  };
}

function makeCatalog(runtimeRoot: string): HostAppsCatalog {
  return HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity: SHOP,
        repositoryId: 'example/shop',
        releaseSha: 'a'.repeat(40),
        runtimeRoot,
        registeredAt: '2026-12-21T00:00:00.000Z',
        targets: [
          makeSystemdTarget({
            id: 'api',
            unit: 'shop-api.service',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:4000/health',
              timeoutMs: 2_000,
            },
          }),
          makeSystemdTarget({
            id: 'web',
            unit: 'shop-web.service',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:4001/',
              timeoutMs: 2_000,
            },
          }),
          makeSystemdTarget({
            id: 'admin',
            unit: 'shop-admin.service',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:4002/ready',
              timeoutMs: 2_000,
            },
          }),
          makeSystemdTarget({
            id: 'billing',
            unit: 'shop-billing.service',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:4003/healthz',
              timeoutMs: 2_000,
            },
          }),
          makeSystemdTarget({
            id: 'worker',
            unit: 'shop-worker.service',
            probe: { kind: 'process', timeoutMs: 2_000 },
          }),
        ],
        routes: [
          {
            id: 'api',
            targetId: 'api',
            domains: ['api.shop.example.invalid'],
            pathPrefix: '/',
            listeners: [{ port: 443, tls: true }],
            exposure: 'public',
            tls: { owner: 'none' },
            upstream: 'http://127.0.0.1:4000',
          },
          {
            id: 'web',
            targetId: 'web',
            domains: ['shop.example.invalid'],
            pathPrefix: '/',
            listeners: [{ port: 443, tls: true }],
            exposure: 'public',
            tls: { owner: 'none' },
            upstream: 'http://127.0.0.1:4001',
          },
          {
            id: 'admin',
            targetId: 'admin',
            domains: ['admin.shop.example.invalid'],
            pathPrefix: '/admin',
            listeners: [{ port: 443, tls: true }],
            exposure: 'public',
            tls: { owner: 'none' },
            upstream: 'http://127.0.0.1:4002',
          },
          {
            id: 'billing',
            targetId: 'billing',
            domains: ['billing.shop.example.invalid'],
            pathPrefix: '/',
            listeners: [{ port: 443, tls: true }],
            exposure: 'public',
            tls: { owner: 'none' },
            upstream: 'http://127.0.0.1:4003',
          },
        ],
        releases: [],
      },
    ],
  });
}

function runningSystemdDriver(runtimeRoot: string): HostAppsDriver {
  return {
    async observe(unit: string) {
      return {
        unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        result: 'success',
        unitFileState: 'enabled',
        pid: 4242,
        restarts: 0,
        activeEnterTimestampMonotonic: 10_000_000,
        activeEnteredAt: '2026-12-21T00:00:00.000Z',
        cpuUsageNSec: 120_000_000n,
        memoryCurrentBytes: 64_000_000,
        memoryPeakBytes: 96_000_000,
        memoryHighBytes: null,
        memoryLimitBytes: 128 * 1024 * 1024,
        cpuQuotaPercent: 25,
        tasksCurrent: 6,
        tasksMax: 128,
        invocationId: '0'.repeat(32),
        workingDirectory: path.join(runtimeRoot, 'releases', 'a'.repeat(40)),
      };
    },
    async start() {},
    async restart() {},
    async journal() {
      return { status: 'unavailable' };
    },
    async proveBoot() {
      return true;
    },
    async probe() {
      return true;
    },
  };
}

describe('read-only export of declared routes, health probes, and live devkit-switch binding', () => {
  test('exports bound, missing, target-mismatch, and host-conflict across routes-read, host-apps, node-snapshot, and NodeAppSummary with backwards compatibility', async () => {
    const dir = await roots.shortRoot('route-export-');
    const stateRoot = path.join(dir, 'apps');
    const runtimeRoot = path.join(dir, 'srv', 'shop');
    const profileFile = path.join(dir, 'apps-profile.json');
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    const catalog = makeCatalog(runtimeRoot);
    const deployment = catalog.deployments[0];
    if (!deployment) throw new Error('missing shop deployment');
    await writeSystemdScopeFixtureManifest({
      runtimeRoot,
      identity: SHOP,
      targets: deployment.targets,
      routes: deployment.routes,
      releaseSha: 'a'.repeat(40),
    });
    await writeFile(path.join(stateRoot, 'catalog.json'), JSON.stringify(catalog));
    await writeFile(
      path.join(stateRoot, 'runtime', 'routes.json'),
      JSON.stringify({ schema: 'node-routes/v1', revision: 1, routes: [] }),
    );
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-edge',
      environment: 'production',
      stateRoot,
    });
    await writeFile(profileFile, JSON.stringify(profile));

    /*
     * Switch holds:
     * - shop-primary-production-api -> bound (matches target + host + owner)
     * - shop-primary-production-web -> MISSING (process running, route gone!)
     * - shop-primary-production-admin -> target-mismatch (wrong port :4999)
     * - foreign-app-primary-production-billing -> host-conflict (holds billing.shop.example.invalid)
     */
    const routing = switchInMemory({
      'shop-primary-production-api': {
        target: '127.0.0.1:4000',
        hosts: ['api.shop.example.invalid'],
        pathPrefix: '/',
        owner: switchOwnerOf(SHOP),
      },
      'shop-primary-production-admin': {
        target: '127.0.0.1:4999',
        hosts: ['admin.shop.example.invalid'],
        pathPrefix: '/admin',
        owner: switchOwnerOf(SHOP),
      },
      'foreign-app-primary-production-billing': {
        target: '127.0.0.1:5003',
        hosts: ['billing.shop.example.invalid'],
        pathPrefix: '/',
        owner: switchOwnerOf(FOREIGN),
      },
    });
    const baseLayout = trafficSwitchNodeLayout({ targetRoot: dir });
    const layout = { ...baseLayout, controlSocket: path.join(dir, 'run/control.sock') };
    await mkdir(path.dirname(layout.policyFile), { recursive: true });
    await writeFile(
      layout.policyFile,
      JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:8080' }),
    );
    await mkdir(path.dirname(layout.controlSocket), { recursive: true });
    const switchStatus = await routing.client.status();
    const switchServer = Bun.serve({
      unix: layout.controlSocket,
      fetch: () => Response.json({ ...switchStatus, listen: '127.0.0.1:8080' }),
    });
    try {
      /* 1. node-routes-read */
      const routesRead = await readNodeRoutes({
        profile,
        switchClient: routing.client,
      });
      const byRoute = new Map(routesRead.declared.map((r) => [r.routeId, r]));
      expect(byRoute.get('api')?.healthProbe).toEqual({
        kind: 'http',
        path: '/health',
        url: 'http://127.0.0.1:4000/health',
      });
      expect(byRoute.get('api')?.switchBinding).toMatchObject({
        status: 'bound',
        service: 'shop-primary-production-api',
        activeTarget: '127.0.0.1:4000',
        expectedTarget: '127.0.0.1:4000',
        hosts: ['api.shop.example.invalid'],
      });
      expect(byRoute.get('web')?.healthProbe).toEqual({
        kind: 'http',
        path: '/',
        url: 'http://127.0.0.1:4001/',
      });
      expect(byRoute.get('web')?.switchBinding?.status).toBe('missing');
      expect(byRoute.get('admin')?.switchBinding).toMatchObject({
        status: 'target-mismatch',
        activeTarget: '127.0.0.1:4999',
        expectedTarget: '127.0.0.1:4002',
      });
      expect(byRoute.get('billing')?.switchBinding).toMatchObject({
        status: 'host-conflict',
        conflictService: 'foreign-app-primary-production-billing',
      });
      for (const route of routesRead.declared) {
        expect(CompatibleDeclaredNodeRouteSchema.safeParse(route).success).toBe(true);
      }

      /* 2. host-apps-snapshot/v4 + backwards-compatible v3/v2 projections */
      const operator = createHostAppsOperator({
        catalogFile: path.join(stateRoot, 'catalog.json'),
        driver: runningSystemdDriver(runtimeRoot),
        trafficRoutes: () =>
          readNodeSwitchRoutes({
            stateRoot,
            layout,
            includeRoot: null,
            effectiveNginx: async () => ({ status: 'unavailable' }),
          }),
      });
      const snapshot = await operator.snapshot();
      expect(CompatibleHostAppsSnapshotSchema.safeParse(snapshot).success).toBe(true);

      const webRow = snapshot.rows.find((row) => row.identity.targetId === 'web');
      expect(webRow?.state).toBe('running');
      expect(webRow?.healthProbe).toEqual({
        kind: 'http',
        path: '/',
        url: 'http://127.0.0.1:4001/',
      });
      expect(webRow?.routes).toEqual([
        expect.objectContaining({
          routeId: 'web',
          targetId: 'web',
          domains: ['shop.example.invalid'],
          switchBinding: expect.objectContaining({ status: 'missing' }),
        }),
      ]);
      const workerRow = snapshot.rows.find((row) => row.identity.targetId === 'worker');
      expect(workerRow?.healthProbe).toEqual({ kind: 'process', path: null, url: null });
      expect(workerRow?.routes).toBeUndefined();

      /* Older v3/v2 readers stay 100% compatible. */
      expect(
        HostAppsSnapshotV3Schema.safeParse(hostAppsSnapshotV3(snapshot)).success,
      ).toBe(true);
      expect(
        HostAppsSnapshotV2Schema.safeParse(hostAppsSnapshotV2(snapshot)).success,
      ).toBe(true);

      /* 3. node-snapshot apps-section/v1 + frozen apps.v1.reader.json + NodeAppSummary facade */
      const assembled = await assembleNodeSnapshot(
        { sections: ['apps'] },
        {
          profileFile,
          stateRoot,
          devkitVersion: '0.322.0',
          readHostAppsSnapshot: () => operator.snapshot(),
        },
      );
      const appsSection = assembled.sections.apps;
      if (appsSection?.status !== 'ok') throw new Error('expected ok apps section');

      const frozenAppsSchema = ReaderJsonDocumentParser.parse(
        JSON.parse(await readFile(FROZEN_APPS_SCHEMA_PATH, 'utf8')),
      );
      expect(
        validateAgainstReaderJsonDocument(frozenAppsSchema, appsSection.data),
      ).toEqual([]);
      expect(
        NODE_SNAPSHOT_SECTION_CONTRACTS.apps.reader.safeParse(appsSection.data).success,
      ).toBe(true);

      const processor = createResidentNodeReadProcessor({
        handlers: {
          snapshot: async () => null,
          failures: async () => null,
          targets: async () => null,
          observations: async () => null,
          plane: async () => null,
          ports: async () => null,
          routes: async () => null,
          databases: async () => null,
          receipt: async () => null,
          log: async () => null,
          nodeSnapshot: async () => assembled,
        },
      });
      const client = createNodeReadOnlyClient({
        delivery: async (request) => processor(null, request),
      });
      const appsResult = await readNodeAppsFromClient(client);
      if (appsResult.status !== 'ok') throw new Error(appsResult.detail);
      const apiSummary = appsResult.apps.find((a) => a.role === 'api');
      const webSummary = appsResult.apps.find((a) => a.role === 'web');
      const billingSummary = appsResult.apps.find((a) => a.role === 'billing');

      expect(apiSummary?.healthProbe).toEqual({
        kind: 'http',
        path: '/health',
        url: 'http://127.0.0.1:4000/health',
      });
      expect(apiSummary?.routes).toEqual([
        expect.objectContaining({
          domain: 'api.shop.example.invalid',
          routeId: 'api',
          status: 'active',
          switchStatus: 'bound',
          switchActiveTarget: '127.0.0.1:4000',
        }),
      ]);
      /* Process is running, but route is missing in devkit-switch -> explicitly inactive + missing! */
      expect(webSummary?.state).toBe('running');
      expect(webSummary?.routes).toEqual([
        expect.objectContaining({
          domain: 'shop.example.invalid',
          routeId: 'web',
          status: 'inactive',
          switchStatus: 'missing',
        }),
      ]);
      expect(billingSummary?.routes).toEqual([
        expect.objectContaining({
          domain: 'billing.shop.example.invalid',
          switchStatus: 'host-conflict',
        }),
      ]);
    } finally {
      switchServer.stop(true);
    }
  });

  test('reports switch-absent without errors when node has no devkit-switch and not-measured when switch is unreachable', async () => {
    const dir = await roots('no-switch-export-');
    const stateRoot = path.join(dir, 'apps');
    const runtimeRoot = path.join(dir, 'srv', 'shop');
    const profileFile = path.join(dir, 'apps-profile.json');
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    const catalog = makeCatalog(runtimeRoot);
    const deployment = catalog.deployments[0];
    if (!deployment) throw new Error('missing shop deployment');
    await writeSystemdScopeFixtureManifest({
      runtimeRoot,
      identity: SHOP,
      targets: deployment.targets,
      routes: deployment.routes,
      releaseSha: 'a'.repeat(40),
    });
    await writeFile(path.join(stateRoot, 'catalog.json'), JSON.stringify(catalog));
    await writeFile(
      path.join(stateRoot, 'runtime', 'routes.json'),
      JSON.stringify({ schema: 'node-routes/v1', revision: 0, routes: [] }),
    );
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-plain',
      environment: 'production',
      stateRoot,
    });
    await writeFile(profileFile, JSON.stringify(profile));

    const absentLayout = trafficSwitchNodeLayout({ targetRoot: dir });
    const routesAbsent = await readNodeRoutes({
      profile,
      switchLayout: absentLayout,
    });
    expect(routesAbsent.declared.length).toBe(4);
    for (const route of routesAbsent.declared) {
      expect(route.switchBinding?.status).toBe('switch-absent');
    }

    const operator = createHostAppsOperator({
      catalogFile: path.join(stateRoot, 'catalog.json'),
      driver: runningSystemdDriver(runtimeRoot),
      trafficRoutes: () =>
        readNodeSwitchRoutes({
          stateRoot,
          layout: absentLayout,
          includeRoot: null,
        }),
    });
    const snapshot = await operator.snapshot();
    const apiRow = snapshot.rows.find((row) => row.identity.targetId === 'api');
    expect(apiRow?.routes?.[0]?.switchBinding?.status).toBe('switch-absent');
    expect(apiRow?.traffic).toEqual({ via: 'direct' });

    /* Switch declared, but control socket does not answer -> not-measured with detail, zero throws. */
    await mkdir(path.dirname(absentLayout.policyFile), { recursive: true });
    await writeFile(
      absentLayout.policyFile,
      JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:8080' }),
    );
    const routesUnavailable = await readNodeRoutes({
      profile,
      switchLayout: absentLayout,
    });
    for (const route of routesUnavailable.declared) {
      expect(route.switchBinding?.status).toBe('not-measured');
      expect(route.switchBinding?.detail).toBeTruthy();
    }
  });
});
