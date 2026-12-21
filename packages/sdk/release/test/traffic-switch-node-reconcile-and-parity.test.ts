import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stopProcessGroup } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildTrafficSwitch,
  startTrafficSwitch,
} from '../../../../test/fixtures/traffic-switch-binary.ts';
import { settleSwitchServicesOnCanonical } from '../src/adapters/systemd-switch-traffic.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
} from '../src/host-apps/contract.ts';
import { reconcileNodeTrafficSwitch } from '../src/host-apps/reconcile-switch.ts';
import {
  type TrafficSwitchClient,
  trafficSwitchClient,
} from '../src/traffic-switch/client.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { readExpectedSwitchServices } from '../src/traffic-switch/node-services.ts';
import { switchOwnerOf, switchServiceName } from '../src/traffic-switch/service-name.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const roots = temporaryRoots({ lifetime: 'file' });
let builtBinary: Promise<string> | undefined;
const switchBinary = () => {
  builtBinary ??= roots('reconcile-parity-switch-bin-').then((root) =>
    buildTrafficSwitch(root),
  );
  return builtBinary;
};

const PROJECT_A: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'project-a',
  deploymentId: 'primary',
  environment: 'production',
};

const PROJECT_B: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'project-b',
  deploymentId: 'primary',
  environment: 'production',
};

function wrapNginx(inner: string): string {
  return `# configuration file /etc/nginx/nginx.conf:\nhttp {\n${inner}\n}\n`;
}

function startBackend(label: string) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      if (new URL(request.url).pathname === '/health') {
        return new Response(`ok:${label}`, { status: 200 });
      }
      return new Response(label, { status: 200 });
    },
  });
}

function makeTarget(
  app: string,
  id: string,
  unit: string,
  port: number,
  pathName = '/health',
): HostAppsCatalog['deployments'][number]['targets'][number] {
  return {
    id,
    kind: 'systemd',
    unit,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 128, cpuPercent: 25 },
    operator: {
      app,
      log: { kind: 'journal' },
      boot: {
        unitFragmentSha256: 'a'.repeat(64),
        executable: 'dist/server.js',
        cwd: '.',
        environmentFile: 'env/app.env',
        probe: {
          kind: 'http',
          url: `http://127.0.0.1:${port}${pathName}`,
          timeoutMs: 2_000,
        },
      },
    },
  };
}

function makeRoute(
  id: string,
  targetId: string,
  domain: string,
  port: number,
): HostAppsCatalog['deployments'][number]['routes'][number] {
  return {
    id,
    targetId,
    domains: [domain],
    pathPrefix: '/',
    listeners: [{ port: 443, tls: true }],
    exposure: 'public',
    tls: { owner: 'none' },
    upstream: `http://127.0.0.1:${port}`,
  };
}

describe('node-wide devkit-switch reconciliation, sibling invariant, and nginx ingress parity', () => {
  test('post-switch invariant check refuses when a sibling service vanishes or changes target during deploy', async () => {
    const base = switchInMemory({
      'project-a-primary-production-api': {
        target: '127.0.0.1:4000',
        hosts: ['api.project-a.example.invalid'],
        owner: switchOwnerOf(PROJECT_A),
      },
    });
    const sabotagingClient: TrafficSwitchClient = {
      ...base.client,
      async deploy(name, request) {
        const result = await base.client.deploy(name, request);
        /* Simulate a broken switch removing the sibling project's route as a side effect. */
        await base.client.remove('project-a-primary-production-api');
        return result;
      },
    };
    await expect(
      settleSwitchServicesOnCanonical({
        client: sabotagingClient,
        services: [
          {
            name: switchServiceName(PROJECT_B, 'api'),
            owner: switchOwnerOf(PROJECT_B),
            process: 'api',
            host: '127.0.0.1',
            canonicalPort: 5000,
            hosts: ['api.project-b.example.invalid'],
            pathPrefix: '/',
            healthPath: '/health',
          },
        ],
      }),
    ).rejects.toThrow('traffic-switch-sibling-route-lost');
  });

  test('reconcileNodeTrafficSwitch migrates legacy keys, restores missing healthy routes, skips failed targets, and audits nginx parity', async () => {
    const root = await roots('reconcile-switch-real-');
    const stateRoot = path.join(root, 'apps');
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    const started = await startTrafficSwitch(await switchBinary(), root);
    const aApi = startBackend('project-a:api');
    const aFront = startBackend('project-a:frontend');
    const bApi = startBackend('project-b:api');
    const bFront = startBackend('project-b:frontend');
    const aAdmin = startBackend('project-a:admin');
    try {
      const client = trafficSwitchClient({ socketPath: started.controlSocket });

      /*
       * Reproduce the real multi-project incident state:
       * - project-b holds legacy unscoped `primary-production-api` and scoped `project-b-primary-production-frontend`
       * - project-a's routes are completely missing from devkit-switch
       * - an orphaned service `orphan-primary-production-api` remains in devkit-switch
       */
      await client.deploy('primary-production-api', {
        target: `127.0.0.1:${bApi.port}`,
        hosts: ['api.project-b.example.invalid'],
        health: { path: '/health', timeoutMs: 2_000 },
      });
      await client.deploy('project-b-primary-production-frontend', {
        target: `127.0.0.1:${bFront.port}`,
        hosts: ['project-b.example.invalid'],
        owner: switchOwnerOf(PROJECT_B),
        health: { path: '/', timeoutMs: 2_000 },
      });
      await client.deploy('orphan-primary-production-api', {
        target: `127.0.0.1:${bApi.port}`,
        hosts: ['orphan.example.invalid'],
        health: { path: '/health', timeoutMs: 2_000 },
      });

      const catalog: HostAppsCatalog = HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: PROJECT_A,
            runtimeRoot: '/srv/project-a',
            registeredAt: '2026-12-21T00:00:00.000Z',
            targets: [
              makeTarget(
                'project-a',
                'api',
                'project-a-api.service',
                aApi.port ?? 0,
                '/health',
              ),
              makeTarget(
                'project-a',
                'frontend',
                'project-a-front.service',
                aFront.port ?? 0,
                '/',
              ),
              makeTarget(
                'project-a',
                'admin',
                'project-a-admin.service',
                aAdmin.port ?? 0,
                '/health',
              ),
            ],
            routes: [
              makeRoute('api', 'api', 'api.project-a.example.invalid', aApi.port ?? 0),
              makeRoute(
                'frontend',
                'frontend',
                'project-a.example.invalid',
                aFront.port ?? 0,
              ),
              makeRoute(
                'admin',
                'admin',
                'admin.project-a.example.invalid',
                aAdmin.port ?? 0,
              ),
            ],
            releases: [],
          },
          {
            identity: PROJECT_B,
            runtimeRoot: '/srv/project-b',
            registeredAt: '2026-12-21T00:00:00.000Z',
            targets: [
              makeTarget(
                'project-b',
                'api',
                'project-b-api.service',
                bApi.port ?? 0,
                '/health',
              ),
              makeTarget(
                'project-b',
                'frontend',
                'project-b-front.service',
                bFront.port ?? 0,
                '/',
              ),
            ],
            routes: [
              makeRoute('api', 'api', 'api.project-b.example.invalid', bApi.port ?? 0),
              makeRoute(
                'frontend',
                'frontend',
                'project-b.example.invalid',
                bFront.port ?? 0,
              ),
            ],
            releases: [],
          },
        ],
      });
      await writeFile(path.join(stateRoot, 'catalog.json'), JSON.stringify(catalog));
      await writeFile(
        path.join(stateRoot, 'runtime', 'routes.json'),
        JSON.stringify({ schema: 'node-routes/v1', revision: 0, routes: [] }),
      );

      /*
       * Effective nginx:
       * - project-a api/frontend/admin + project-b api + ghost.example.invalid proxy to switch
       * - project-b.example.invalid bypasses switch directly to bFront port (drift!)
       * - www.project-a.example.invalid is redirect-only (must NOT trigger parity error)
       */
      const nginxText = wrapNginx(`
        server {
          listen 443 ssl;
          server_name api.project-a.example.invalid project-a.example.invalid admin.project-a.example.invalid api.project-b.example.invalid ghost.example.invalid;
          location / {
            proxy_pass http://${started.address};
            proxy_http_version 1.1;
            proxy_set_header Host $host;
          }
        }
        server {
          listen 443 ssl;
          server_name project-b.example.invalid;
          location / {
            proxy_pass http://127.0.0.1:${bFront.port};
            proxy_http_version 1.1;
            proxy_set_header Host $host;
          }
        }
        server {
          listen 80;
          server_name www.project-a.example.invalid;
          return 301 https://project-a.example.invalid$request_uri;
        }
      `);

      const receipt = await reconcileNodeTrafficSwitch({
        stateRoot,
        catalog,
        client,
        includeRoot: null,
        effectiveNginx: async () => ({ status: 'ok', text: nginxText }),
        targets: [
          {
            identity: { ...PROJECT_A, targetId: 'api' },
            status: 'already-running',
          },
          {
            identity: { ...PROJECT_A, targetId: 'frontend' },
            status: 'already-running',
          },
          {
            identity: { ...PROJECT_A, targetId: 'admin' },
            status: 'failed',
            cause: 'unit-down',
          },
          {
            identity: { ...PROJECT_B, targetId: 'api' },
            status: 'already-running',
          },
          {
            identity: { ...PROJECT_B, targetId: 'frontend' },
            status: 'already-running',
          },
        ],
      });

      /* Drift remains (orphan, unrouted nginx hosts, nginx bypass) -> status is explicitly degraded. */
      expect(receipt.status).toBe('degraded');
      if (receipt.status !== 'degraded') throw new Error('expected degraded');

      /* 1. Legacy key migrated to project-b-primary-production-api. */
      expect(receipt.migrated).toEqual([
        { from: 'primary-production-api', to: 'project-b-primary-production-api' },
      ]);

      /* 2. Missing healthy routes for project-a restored; failed admin target skipped. */
      expect(receipt.restored.map((r) => r.service).sort()).toEqual([
        'project-a-primary-production-api',
        'project-a-primary-production-frontend',
      ]);

      /* Live traffic for project-a now answers 200 through the real switch. */
      const aFrontRes = await fetch(`http://${started.address}/`, {
        headers: { host: 'project-a.example.invalid' },
      });
      expect(aFrontRes.status).toBe(200);
      expect(await aFrontRes.text()).toBe('project-a:frontend');

      const aApiRes = await fetch(`http://${started.address}/health`, {
        headers: { host: 'api.project-a.example.invalid' },
      });
      expect(aApiRes.status).toBe(200);
      expect(await aApiRes.text()).toBe('ok:project-a:api');

      /* 3. Parity findings accurately surface orphan, unrouted nginx host, and nginx bypass — never redirect-only host. */
      expect(receipt.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'switch-service-missing',
            service: 'project-a-primary-production-admin',
          }),
          expect.objectContaining({
            code: 'switch-service-orphaned',
            service: 'orphan-primary-production-api',
            host: 'orphan.example.invalid',
          }),
          expect.objectContaining({
            code: 'nginx-switch-host-unrouted',
            host: 'ghost.example.invalid',
          }),
          expect.objectContaining({
            code: 'nginx-switch-host-unrouted',
            host: 'admin.project-a.example.invalid',
          }),
          expect.objectContaining({
            code: 'switch-service-nginx-bypass',
            service: 'project-b-primary-production-frontend',
            host: 'project-b.example.invalid',
          }),
        ]),
      );
      expect(
        receipt.findings.some((item) => item.host === 'www.project-a.example.invalid'),
      ).toBe(false);

      /* 4. inspectTrafficSwitchNode reports the same parity findings. */
      const layoutDir = await roots.shortRoot('inspect-parity-');
      const baseLayout = trafficSwitchNodeLayout({ targetRoot: layoutDir });
      const layout = { ...baseLayout, controlSocket: started.controlSocket };
      await mkdir(path.dirname(layout.policyFile), { recursive: true });
      await writeFile(
        layout.policyFile,
        JSON.stringify({
          schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
          listen: started.address,
        }),
      );
      await mkdir(path.dirname(layout.serviceUnitFile), { recursive: true });
      await writeFile(layout.serviceUnitFile, '[Service]\n');

      const report = await inspectTrafficSwitchNode({
        layout,
        devkitVersion: '0.322.0',
        expectedServices: (listen) =>
          readExpectedSwitchServices({
            stateRoot,
            listen,
            includeRoot: null,
            effectiveNginx: async () => ({ status: 'ok', text: nginxText }),
          }),
        effectiveNginx: async () => ({ status: 'ok', text: nginxText }),
        catalog: async () => catalog,
        socketState: async () => 'active',
        serviceState: async () => ({ activeState: 'active', restarts: 0, mainPid: 42 }),
      });
      expect(report.parity?.map((p) => p.code)).toEqual(
        expect.arrayContaining([
          'switch-service-orphaned',
          'nginx-switch-host-unrouted',
          'switch-service-nginx-bypass',
        ]),
      );
    } finally {
      aApi.stop(true);
      aFront.stop(true);
      bApi.stop(true);
      bFront.stop(true);
      aAdmin.stop(true);
      await stopProcessGroup(started.process);
    }
  }, 120_000);
});
