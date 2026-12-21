import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsCpuSampler } from '../src/host-apps/row-projection.ts';
import { createHostAppsSnapshotReader } from '../src/host-apps/snapshot.ts';
import { hostAppsSnapshotV2 } from '../src/host-apps/snapshot-v2.ts';
import type { TrafficSwitchStatus } from '../src/traffic-switch/contract.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import {
  type NodeSwitchRoutes,
  readNodeSwitchRoutes,
} from '../src/traffic-switch/node-routes.ts';
import type { SwitchRouteView } from '../src/traffic-switch/node-services.ts';
import {
  createPresentationNodeFixture,
  identity,
} from './fixtures/host-apps-presentation.ts';

/*
 * A row of `apps` says where the node sends its route's traffic: through the switch, and to which
 * of the role's two ports, or straight to the process; and that it cannot say, with the reason,
 * when the switch does not answer.
 */

const roots = temporaryRoots();
const LISTEN = '127.0.0.1:39261';

const driver: HostAppsDriver = {
  observe: async () => {
    throw new Error('unexpected systemd observe in fixture');
  },
  restart: async () => {},
  journal: async () => ({ status: 'unavailable' }),
  proveBoot: async () => true,
  start: async () => {},
  probe: async () => true,
};

async function rowWith(trafficRoutes?: () => Promise<NodeSwitchRoutes>) {
  const fixture = await createPresentationNodeFixture(undefined, {
    targetCount: 2,
    routes: [
      {
        id: 'api',
        targetId: 'api',
        pathPrefix: '/',
        exposure: null,
        tls: { owner: 'none' },
        domains: ['api.example.invalid'],
        listeners: [{ port: 80, tls: false }],
        upstream: 'http://127.0.0.1:4000',
      },
    ],
  });
  const snapshot = await createHostAppsSnapshotReader({
    catalogFile: fixture.catalogFile,
    now: () => new Date('2026-12-08T10:00:00.000Z'),
    driver,
    readUptimeSeconds: async () => 120,
    cpu: createHostAppsCpuSampler({
      nowMs: () => Date.now(),
      maxSampleIntervalMs: 60_000,
    }),
    certificates: undefined,
    ...(trafficRoutes ? { trafficRoutes } : {}),
  })();
  const routed = snapshot.rows.find((row) => row.identity.targetId === 'api');
  const unrouted = snapshot.rows.find((row) => row.identity.targetId !== 'api');
  return { snapshot, routed, unrouted };
}

const view = (
  slot: 'canonical' | 'standby' | 'absent',
  target: string | null,
): SwitchRouteView => ({
  identity,
  route: 'api',
  targetId: 'api',
  service: 'primary-production-api',
  canonical: '127.0.0.1:4000',
  standby: '127.0.0.1:4001',
  target,
  slot,
  state: target === null ? null : 'running',
  draining:
    slot === 'standby' ? [{ address: '127.0.0.1:4000', inflight: 1, webSockets: 0 }] : [],
});

test('a routed row reads where the switch sends it, and a v2 reader is not shown the field', async () => {
  const { snapshot, routed, unrouted } = await rowWith(async () => ({
    status: 'observed',
    listen: LISTEN,
    views: [view('standby', '127.0.0.1:4001')],
  }));
  expect(routed?.traffic).toEqual({
    via: 'switch',
    routes: [
      {
        route: 'api',
        service: 'primary-production-api',
        slot: 'standby',
        target: '127.0.0.1:4001',
        draining: true,
      },
    ],
  });
  /* A row no route serves has no traffic to say anything of. */
  expect(unrouted).toBeDefined();
  expect(unrouted).not.toHaveProperty('traffic');
  expect(HostAppsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  for (const row of hostAppsSnapshotV2(snapshot).rows)
    expect(row).not.toHaveProperty('traffic');
});

test('a route the node sends straight to the process is direct, and a switch that does not answer is unavailable with its reason', async () => {
  expect(
    (await rowWith(async () => ({ status: 'observed', listen: LISTEN, views: [] })))
      .routed?.traffic,
  ).toEqual({ via: 'direct' });
  expect((await rowWith(async () => ({ status: 'undeclared' }))).routed?.traffic).toEqual(
    {
      via: 'direct',
    },
  );
  expect(
    (
      await rowWith(async () => ({
        status: 'unavailable',
        reason: 'switch-not-answering',
        detail: '/run/switch.sock: nothing answers',
      }))
    ).routed?.traffic,
  ).toEqual({
    via: 'unavailable',
    reason: 'switch-not-answering',
    detail: '/run/switch.sock: nothing answers',
  });
  /* A reader nobody gave the switch to says nothing rather than guessing direct. */
  expect((await rowWith()).routed).not.toHaveProperty('traffic');
});

test("the node's switch routes are read from its declaration, its control socket and its route registry", async () => {
  const root = await roots('node-switch-routes-');
  const layout = {
    ...trafficSwitchNodeLayout({ targetRoot: root }),
    controlSocket: path.join(root, 'run/control.sock'),
  };
  const stateRoot = path.join(root, 'state');
  await mkdir(stateRoot, { recursive: true });
  expect(await readNodeSwitchRoutes({ stateRoot, layout })).toEqual({
    status: 'undeclared',
  });
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: LISTEN }),
  );
  expect(await readNodeSwitchRoutes({ stateRoot, layout })).toMatchObject({
    status: 'unavailable',
    reason: 'switch-not-answering',
    detail: expect.stringContaining(layout.controlSocket),
  });
  await mkdir(path.dirname(layout.controlSocket), { recursive: true });
  const status: TrafficSwitchStatus = {
    schema: 'traffic-switch-status/v1',
    version: '1.0.0',
    pid: 1,
    startedAt: '2026-12-08T00:00:00.000Z',
    listen: LISTEN,
    stateUnreadable: null,
    services: [],
  };
  const server = Bun.serve({
    unix: layout.controlSocket,
    fetch: () => Response.json(status),
  });
  try {
    /* A route registry that cannot be read is not the same as one that holds no route. */
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    await writeFile(path.join(stateRoot, 'runtime', 'routes.json'), '{not json');
    expect(await readNodeSwitchRoutes({ stateRoot, layout })).toMatchObject({
      status: 'unavailable',
      reason: 'routes-unreadable',
    });
    await writeFile(
      path.join(stateRoot, 'runtime', 'routes.json'),
      JSON.stringify({ schema: 'node-routes/v1', revision: 0, routes: [] }),
    );
    await writeFile(
      path.join(stateRoot, 'catalog.json'),
      JSON.stringify({ schema: 'host-apps-catalog/v1', revision: 0, deployments: [] }),
    );
    expect(await readNodeSwitchRoutes({ stateRoot, layout })).toMatchObject({
      status: 'observed',
      listen: LISTEN,
      views: [],
    });
  } finally {
    server.stop(true);
  }
});
