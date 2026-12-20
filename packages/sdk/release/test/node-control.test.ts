import { describe, expect, test } from 'bun:test';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { HostRouteDeclarationSchema } from '../src/contract/routing.ts';
import { HostAppRowSchema, HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import {
  planRevisionPublication,
  revisionServingDigest,
} from '../src/node/revision/revision-publication.ts';
import {
  createCatalogHostRoutingInventoryReader,
  createHostRoutingInventoryReader,
} from '../src/node/route/routing.ts';
import {
  type NodeRouteFragment,
  NodeRouteFragmentSchema,
} from '../src/node/route/schema.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';

const deployment = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'alpha',
  deploymentId: 'api',
  environment: 'production',
});

const releaseSha = 'a'.repeat(40);
const loopbackUpstream = ['http:', '', '127.0.0.1:3000'].join('/');

const appRow = HostAppRowSchema.parse({
  identity: { ...deployment, targetId: 'web' },
  management: 'release',
  selector: 'alpha-api-web',
  alias: 'alpha',
  process: 'web',
  state: 'running',
  incident: null,
  releaseSha,
  unit: 'alpha.service',
  pid: 42,
  uptimeMs: 1_000,
  restarts: 0,
  cpuUsageNSec: 1,
  cpuUsageNSecExact: '1',
  memoryCurrentBytes: 1,
  memoryPeakBytes: 1,
  memoryHighBytes: 1,
  memoryLimitBytes: 1,
  tasksCurrent: 1,
  metricEvidence: Object.fromEntries(
    [
      'cpuUsageNSec',
      'cpuPercent',
      'memoryCurrentBytes',
      'memoryPeakBytes',
      'memoryHighBytes',
      'memoryLimitBytes',
      'tasksCurrent',
    ].map((metric) => [
      metric,
      {
        status: 'measured',
        source: 'systemd-cgroup',
        capturedAt: '2026-08-23T00:00:00.000Z',
        sampleWindowMs: null,
      },
    ]),
  ),
  contract: 'operator-v1',
});

const appSnapshot = HostAppsSnapshotSchema.parse({
  schema: 'host-apps-snapshot/v4',
  catalogRevision: 7,
  revisionSha256: 'b'.repeat(64),
  capturedAt: '2026-08-23T00:00:00.000Z',
  outcome: 'ok',
  rows: [appRow],
  errors: [],
});

const routeDeclaration = HostRouteDeclarationSchema.parse({
  schema: 'host-route-declaration/v1',
  id: 'api-public',
  deployment,
  targetId: 'web',
  domains: ['api.example.com'],
  listeners: [{ port: 443, tls: true }],
  upstream: loopbackUpstream,
  tls: {
    owner: 'external',
    certificateFile: '/etc/tls/cert.pem',
    keyFile: '/etc/tls/key.pem',
  },
});

const selectiveReleasePlan = ComponentReleasePlanSchema.parse({
  schemaVersion: 5,
  kind: 'selective',
  reason: 'application source changed',
  changedPaths: ['src/api.ts'],
  adoptionPaths: [],
  controlPlanePaths: [],
  components: ['api'],
  gates: ['syntax', 'full-suite'],
  deferrableGates: ['full-suite'],
  builds: ['api'],
  outputs: ['dist/api'],
  reusedOutputs: [],
  processes: ['api'],
  processOutputs: { api: ['dist/api'] },
  probes: ['public'],
  databaseImpact: false,
  targetBindingStrategy: 'zero-downtime',
});

describe('canonical node-control model', () => {
  test('reads declared nginx routing from one fixed effective-config boundary', async () => {
    const reader = createHostRoutingInventoryReader({
      nodeId: 'node-a',
      catalogRevision: 7,
      declarations: [routeDeclaration],
      appRows: [appRow],
      now: () => new Date('2026-08-23T00:00:00.000Z'),
      driver: {
        async effectiveConfig() {
          return {
            status: 'ok',
            text: `server {
              listen 443 ssl;
              server_name api.example.com;
              ssl_certificate /etc/tls/cert.pem;
              ssl_certificate_key /etc/tls/key.pem;
              location / { proxy_pass ${loopbackUpstream}; }
            }`,
          };
        },
      },
    });
    const snapshot = await reader.read();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.rows[0]).toMatchObject({
      status: 'serving',
      releaseSha,
      effectiveUpstreams: [loopbackUpstream],
    });
  });

  test('derives routing selectors only from the exact installed catalog revision', async () => {
    const reader = createCatalogHostRoutingInventoryReader({
      nodeId: 'node-a',
      catalog: {
        schema: 'host-apps-catalog/v1',
        revision: 7,
        deployments: [
          {
            identity: deployment,
            runtimeRoot: '/srv/alpha',
            targets: [
              {
                id: 'web',
                kind: 'systemd',
                unit: 'alpha.service',
                lifecycle: 'continuous',
                criticality: 'critical',
                probes: ['health'],
                resourceBudget: { memoryMb: 256, cpuPercent: 50 },
              },
            ],
            routes: [
              {
                id: routeDeclaration.id,
                targetId: routeDeclaration.targetId,
                domains: routeDeclaration.domains,
                listeners: routeDeclaration.listeners,
                upstream: routeDeclaration.upstream,
              },
            ],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-08-23T00:00:00.000Z',
          },
        ],
      },
      apps: appSnapshot,
      now: () => new Date('2026-08-23T00:00:00.000Z'),
      driver: {
        async effectiveConfig() {
          return {
            status: 'ok',
            text: `server { listen 443 ssl; server_name api.example.com; proxy_pass ${loopbackUpstream}; }`,
          };
        },
      },
    });
    expect((await reader.read()).rows[0]?.declaration.id).toBe('api-public');
    expect(() =>
      createCatalogHostRoutingInventoryReader({
        nodeId: 'node-a',
        catalog: {
          schema: 'host-apps-catalog/v1',
          revision: 8,
          deployments: [],
        },
        apps: appSnapshot,
      }),
    ).toThrow('exact host apps catalog revision');
  });

  test('a route the node installed to its traffic switch is read as served through the switch', async () => {
    const switchUpstream = ['http:', '', '127.0.0.1:39282'].join('/');
    const fragment = NodeRouteFragmentSchema.parse({
      schema: 'node-route-fragment/v1',
      identity: deployment,
      routeId: routeDeclaration.id,
      file: '/etc/nginx/devkit/alpha.conf',
      sha256: 'b'.repeat(64),
      exposure: 'public',
      bindAddress: '0.0.0.0',
      domains: routeDeclaration.domains,
      listeners: routeDeclaration.listeners,
      upstream: switchUpstream,
      certificate: null,
    });
    const read = (installed: NodeRouteFragment[]) =>
      createCatalogHostRoutingInventoryReader({
        nodeId: 'node-a',
        catalog: {
          schema: 'host-apps-catalog/v1',
          revision: 7,
          deployments: [
            {
              identity: deployment,
              runtimeRoot: '/srv/alpha',
              targets: [
                {
                  id: 'web',
                  kind: 'systemd',
                  unit: 'alpha.service',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: ['health'],
                  resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                },
              ],
              routes: [
                {
                  id: routeDeclaration.id,
                  targetId: routeDeclaration.targetId,
                  domains: routeDeclaration.domains,
                  listeners: routeDeclaration.listeners,
                  upstream: routeDeclaration.upstream,
                  tls: routeDeclaration.tls,
                },
              ],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-08-23T00:00:00.000Z',
            },
          ],
        },
        apps: appSnapshot,
        now: () => new Date('2026-08-23T00:00:00.000Z'),
        throughSwitch: { listen: '127.0.0.1:39282', installed },
        driver: {
          async effectiveConfig() {
            return {
              status: 'ok',
              text: `server {
                listen 443 ssl;
                server_name api.example.com;
                ssl_certificate /etc/tls/cert.pem;
                ssl_certificate_key /etc/tls/key.pem;
                location / { proxy_pass ${switchUpstream}; }
              }`,
            };
          },
        },
      }).read();
    expect((await read([fragment])).rows[0]).toMatchObject({ status: 'serving' });
    /* Without the node's record of installing it there, the switch is a foreign upstream. */
    expect((await read([])).rows[0]?.reasons).toContain('upstream-mismatch');
  });

  test('bounds expedited revision publication', async () => {
    const expedited = planRevisionPublication({
      source: {
        kind: 'workspace-snapshot',
        sha: 'b'.repeat(40),
        baseSha: releaseSha,
        parentSha: releaseSha,
      },
      policy: 'expedited',
      reason: 'Publish a bounded application correction',
      releasePlan: selectiveReleasePlan,
    });
    expect(expedited.omittedGates).toEqual(['full-suite']);
    expect(expedited.lifecycle).toEqual([
      'source-resolved',
      'planned',
      'gated',
      'candidate-sealed',
      'activated',
      'verified',
      'terminal',
    ]);
    const databasePublication = planRevisionPublication({
      source: { kind: 'committed', sha: releaseSha },
      policy: 'expedited',
      reason: 'Publish a database migration revision',
      releasePlan: {
        ...selectiveReleasePlan,
        databaseImpact: true,
      },
    });
    expect(databasePublication.omittedGates).toEqual([]);
    const servingDigest = revisionServingDigest({
      outputTrees: { 'dist/api': 'd'.repeat(64) },
      processBindings: {
        api: {
          sha: 'b'.repeat(40),
          releaseRoot: '/srv/alpha/releases/snapshot',
          outputs: { 'dist/api': 'd'.repeat(64) },
        },
      },
    });
    expect(servingDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});
