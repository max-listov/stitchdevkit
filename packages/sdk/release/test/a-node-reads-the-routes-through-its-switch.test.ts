import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { TrafficSwitchStatus } from '../src/traffic-switch/contract.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { NODE_TRAFFIC_SWITCH_READ } from '../src/traffic-switch/node-report.ts';
import { readExpectedSwitchServices } from '../src/traffic-switch/node-services.ts';

/*
 * The node's report of its switch, the one `apps doctor` and the node read service answer with:
 * each route the node installed to the switch beside what the switch holds for it, read from a
 * node state of the run's own and a control socket that answers as the switch would.
 */

const roots = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};
const LISTEN = '127.0.0.1:39258';

async function nodeState() {
  const stateRoot = await roots('switch-routes-');
  const fragment = (routeId: string) => ({
    schema: 'node-route-fragment/v1',
    identity,
    routeId,
    file: `/etc/nginx/devkit/${routeId}.conf`,
    sha256: 'c'.repeat(64),
    exposure: 'public',
    bindAddress: '0.0.0.0',
    domains: [`${routeId}.example.invalid`],
    listeners: [{ port: 80, tls: false }],
    upstream: `http://${LISTEN}`,
    certificate: null,
  });
  const ids = ['web', 'api', 'admin', 'docs'];
  await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
  await writeFile(
    path.join(stateRoot, 'runtime', 'routes.json'),
    JSON.stringify({ schema: 'node-routes/v1', revision: 1, routes: ids.map(fragment) }),
  );
  const ports: Record<string, number> = { web: 3000, api: 4000, admin: 5000, docs: 6000 };
  await writeFile(
    path.join(stateRoot, 'catalog.json'),
    JSON.stringify({
      schema: 'host-apps-catalog/v1',
      revision: 1,
      deployments: [
        {
          identity,
          runtimeRoot: '/srv/shop',
          targets: ids.map((id) => ({
            id,
            kind: 'systemd',
            unit: `shop-${id}.service`,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 128, cpuPercent: 25 },
          })),
          routes: ids.map((id) => ({
            id,
            targetId: id,
            domains: [`${id}.example.invalid`],
            listeners: [{ port: 80, tls: false }],
            upstream: `http://127.0.0.1:${ports[id]}`,
          })),
          releases: [],
          ownedSystemdTargets: [],
          registeredAt: '2026-12-08T00:00:00.000Z',
        },
      ],
    }),
  );
  const at = '2026-12-08T00:00:00.000Z';
  await writeFile(
    path.join(stateRoot, 'deployment-reservations.json'),
    JSON.stringify({
      schema: 'deployment-reservations/v1',
      revision: 1,
      range: { from: 3000, to: 7999 },
      /* The standby port of a role behind the switch is a v1 reservation of its own. */
      reservations: ids.flatMap((id) => [
        {
          identity,
          variable: `${id}:PORT`,
          port: ports[id],
          assignedAt: at,
          probe: { outcome: 'not-probed', observedAt: at },
        },
        ...(id === 'docs'
          ? []
          : [
              {
                identity,
                variable: `devkit-standby-${id}:PORT`,
                port: (ports[id] ?? 0) + 1,
                assignedAt: at,
                probe: { outcome: 'not-probed', observedAt: at },
              },
            ]),
      ]),
      quarantined: [],
    }),
  );
  return stateRoot;
}

const held = (
  name: string,
  target: string,
  extra: Partial<TrafficSwitchStatus['services'][number]> = {},
): TrafficSwitchStatus['services'][number] => ({
  name,
  hosts: [],
  pathPrefix: '/',
  maxConnections: 0,
  state: 'running',
  pausedAt: null,
  queued: 0,
  target: { address: target, inflight: 0, webSockets: 0 },
  draining: [],
  counters: { requests: 0, failures: 0, rejected: 0, targetErrors: 0 },
  lastSwitchAt: null,
  ...extra,
});

/** A declared, installed switch whose control socket answers `status`, under the run's scratch. */
async function answeringSwitch(services: TrafficSwitchStatus['services']) {
  const root = await roots('switch-routes-layout-');
  const layout = {
    ...trafficSwitchNodeLayout({ targetRoot: root }),
    controlSocket: path.join(root, 'run/control.sock'),
  };
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: LISTEN }),
  );
  await mkdir(path.dirname(layout.binary), { recursive: true });
  await writeFile(layout.binary, '');
  await mkdir(path.dirname(layout.controlSocket), { recursive: true });
  const status: TrafficSwitchStatus = {
    schema: 'traffic-switch-status/v1',
    version: '1.0.0',
    pid: 4242,
    startedAt: '2026-12-08T00:00:00.000Z',
    listen: LISTEN,
    stateUnreadable: null,
    services,
  };
  const server = Bun.serve({
    unix: layout.controlSocket,
    fetch: () => Response.json(status),
  });
  return { layout, stop: () => server.stop(true) };
}

const systemd = {
  socketState: async () => 'active',
  serviceState: async () => ({ activeState: 'active', mainPid: 4242, restarts: 0 }),
};

test('each route through the switch is read with its two ports, where it is sent and what drains', async () => {
  const stateRoot = await nodeState();
  const node = await answeringSwitch([
    held('shop-primary-production-web', '127.0.0.1:3000'),
    held('shop-primary-production-api', '127.0.0.1:4001', {
      draining: [{ address: '127.0.0.1:4000', inflight: 2, webSockets: 1 }],
    }),
    held('shop-primary-production-admin', '127.0.0.1:5900'),
  ]);
  try {
    const report = await inspectTrafficSwitchNode({
      layout: node.layout,
      devkitVersion: '1.0.0',
      ...systemd,
      expectedServices: (listen) => readExpectedSwitchServices({ stateRoot, listen }),
    });
    expect(report.serviceState).toBe('active');
    expect(report.binaryVersion).toBe('1.0.0');
    expect(report.routes).toEqual({
      status: 'observed',
      items: [
        {
          identity,
          route: 'web',
          targetId: 'web',
          service: 'shop-primary-production-web',
          canonical: '127.0.0.1:3000',
          standby: '127.0.0.1:3001',
          target: '127.0.0.1:3000',
          slot: 'canonical',
          state: 'running',
          draining: [],
        },
        {
          identity,
          route: 'api',
          targetId: 'api',
          service: 'shop-primary-production-api',
          canonical: '127.0.0.1:4000',
          standby: '127.0.0.1:4001',
          target: '127.0.0.1:4001',
          slot: 'standby',
          state: 'running',
          draining: [{ address: '127.0.0.1:4000', inflight: 2, webSockets: 1 }],
        },
        {
          identity,
          route: 'admin',
          targetId: 'admin',
          service: 'shop-primary-production-admin',
          canonical: '127.0.0.1:5000',
          standby: '127.0.0.1:5001',
          target: '127.0.0.1:5900',
          slot: 'foreign',
          state: 'running',
          draining: [],
        },
        {
          identity,
          route: 'docs',
          targetId: 'docs',
          service: 'shop-primary-production-docs',
          canonical: '127.0.0.1:6000',
          standby: null,
          target: null,
          slot: 'absent',
          state: null,
          draining: [],
        },
      ],
    });

    /* The node read answers the same report, and both the owner's and a tolerant reader take it. */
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
        trafficSwitch: async () => report,
      },
    });
    const answer = await processor(null, {
      schema: 'resident-node-read-request/v1',
      requestId: crypto.randomUUID(),
      operation: NODE_TRAFFIC_SWITCH_READ,
    });
    expect(ResidentNodeReadResponseSchema.parse(answer)).toMatchObject({
      status: 'ok',
      operation: NODE_TRAFFIC_SWITCH_READ,
      result: report,
    });
    const tolerant = readCompatibleResidentNodeResponse({
      ...answer,
      result: {
        ...report,
        findings: ['a-finding-of-a-newer-node'],
        routes: { status: 'a-status-of-a-newer-node' },
      },
    });
    expect(tolerant.status).toBe('supported');
  } finally {
    node.stop();
  }
});

test('routes that cannot be read, or a switch that does not answer, are unavailable with the reason, never an empty list', async () => {
  const node = await answeringSwitch([]);
  try {
    const unreadable = await inspectTrafficSwitchNode({
      layout: node.layout,
      devkitVersion: '1.0.0',
      ...systemd,
      expectedServices: async () => {
        throw new Error('catalog.json: unexpected end of JSON input');
      },
    });
    expect(unreadable.findings).toEqual(['services-unreadable']);
    expect(unreadable.routes).toEqual({
      status: 'unavailable',
      reason: 'routes-unreadable',
      detail: 'catalog.json: unexpected end of JSON input',
    });
  } finally {
    node.stop();
  }
  const silent = await inspectTrafficSwitchNode({
    layout: node.layout,
    devkitVersion: '1.0.0',
    ...systemd,
    expectedServices: async () => [],
  });
  expect(silent.routes).toMatchObject({
    status: 'unavailable',
    reason: 'switch-not-answering',
  });
  expect(silent.findings).toContain('not-answering');
});

test("a grant's upstream block that does not reach the switch is a finding, and unreadable nginx is one too", async () => {
  const stateRoot = await nodeState();
  const domainPolicies = [
    NodeRouteDomainPolicySchema.parse({
      identity,
      domains: ['web.example.invalid'],
      proxyPolicies: { web: { upstreamAlias: 'shop_web' } },
    }),
    NodeRouteDomainPolicySchema.parse({
      identity,
      domains: ['api.example.invalid'],
      proxyPolicies: { api: { upstreamAlias: 'shop_api' } },
    }),
  ];
  const expected = await readExpectedSwitchServices({
    stateRoot,
    listen: LISTEN,
    domainPolicies,
  });
  expect(expected.map((one) => [one.route, one.upstreamAlias])).toEqual([
    ['web', 'shop_web'],
    ['api', 'shop_api'],
    ['admin', null],
    ['docs', null],
  ]);
  const node = await answeringSwitch([
    held('shop-primary-production-web', '127.0.0.1:3000'),
    held('shop-primary-production-api', '127.0.0.1:4000'),
    held('shop-primary-production-admin', '127.0.0.1:5000'),
    held('shop-primary-production-docs', '127.0.0.1:6000'),
  ]);
  /* shop_web lists the switch; shop_api still lists the process the switch now stands before. */
  const nginx = [
    `upstream shop_web { server ${LISTEN}; keepalive 64; }`,
    'upstream shop_api { server 127.0.0.1:4000; }',
  ].join('\n');
  try {
    const read = (
      effective: () => Promise<
        { status: 'ok'; text: string } | { status: 'unavailable' }
      >,
    ) =>
      inspectTrafficSwitchNode({
        layout: node.layout,
        devkitVersion: '1.0.0',
        ...systemd,
        expectedServices: async () => expected,
        effectiveNginx: effective,
      });
    const report = await read(async () => ({ status: 'ok', text: nginx }));
    expect(report.findings).toEqual([]);
    expect(report.services).toEqual([
      {
        service: 'shop-primary-production-api',
        route: 'api',
        finding: 'switch-upstream-alias-elsewhere',
      },
    ]);
    const unknown = await read(async () => ({ status: 'unavailable' }));
    expect(unknown.findings).toEqual(['nginx-unreadable']);
    expect(unknown.services).toEqual([]);
  } finally {
    node.stop();
  }
});
