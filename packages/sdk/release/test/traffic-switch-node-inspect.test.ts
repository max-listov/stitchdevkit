import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type { TrafficSwitchStatus } from '../src/traffic-switch/contract.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS } from '../src/traffic-switch/node-service-state.ts';
import {
  type ExpectedSwitchService,
  readExpectedSwitchServices,
} from '../src/traffic-switch/node-services.ts';
import { TrafficSwitchInstallRefusal } from '../src/traffic-switch/node-systemctl.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';

/*
 * What `apps doctor` says about the node's switch, read from a layout in the run's scratch: the
 * control socket there answers nothing, systemd is replaced by the answer a test gives, and the
 * running switch is proved by the native install test.
 */

const roots = temporaryRoots();

async function layoutIn(root: string) {
  const layout = trafficSwitchNodeLayout({ targetRoot: root });
  return { ...layout, controlSocket: path.join(root, 'run/control.sock') };
}

test('a node that declares no switch and has none reports nothing to find', async () => {
  const layout = await layoutIn(await roots('switch-inspect-'));
  expect(
    await inspectTrafficSwitchNode({
      layout,
      devkitVersion: '1.0.0',
      socketState: async () => 'inactive',
    }),
  ).toEqual({
    schema: 'traffic-switch-node/v1',
    declared: false,
    installed: false,
    devkitVersion: '1.0.0',
    binaryVersion: null,
    socketActive: null,
    restarts: null,
    serviceState: null,
    answer: { status: 'not-asked' },
    findings: [],
    services: [],
    routes: { status: 'not-asked' },
  });
});

test('a declared switch that is not installed, not held and not answering is named for each', async () => {
  const layout = await layoutIn(await roots('switch-inspect-'));
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39253' }),
  );
  const report = await inspectTrafficSwitchNode({
    layout,
    devkitVersion: '1.0.0',
    socketState: async () => 'inactive',
  });
  expect(report.findings).toEqual(['not-installed', 'socket-inactive', 'not-answering']);
  expect(report.answer.status).toBe('traffic-switch-unreachable');
});

test('units left without a declaration are a finding, and the doctor is degraded by any finding', async () => {
  const layout = await layoutIn(await roots('switch-inspect-'));
  await mkdir(path.dirname(layout.serviceUnitFile), { recursive: true });
  await writeFile(layout.serviceUnitFile, '[Service]\n');
  const leftover = await inspectTrafficSwitchNode({
    layout,
    devkitVersion: '1.0.0',
    socketState: async () => 'inactive',
  });
  expect(leftover.findings).toEqual(['installed-without-declaration']);

  const operator: Parameters<typeof hostAppsDoctor>[0] = {
    snapshot: async () =>
      HostAppsSnapshotSchema.parse({
        schema: 'host-apps-snapshot/v4',
        outcome: 'ok',
        capturedAt: '2026-12-08T00:00:00.000Z',
        catalogRevision: 1,
        revisionSha256: 'a'.repeat(64),
        rows: [],
        errors: [],
      }),
    eventEvidence: async () => ({ status: 'ok', events: [] }),
    pendingRestartIntents: async () => [],
    releasesOfAnotherIdentity: async () => [],
  };
  const options: NonNullable<Parameters<typeof hostAppsDoctor>[1]> = {
    gitVersion: async () => 'git version 2.43.0',
    resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
    inspectNodeRuntimes: emptyNodeRuntimes,
    readMemoryPauses: async () => ({
      status: 'unmanaged',
      observedAt: '2026-12-08T00:00:00.000Z',
    }),
  };
  const healthy = await hostAppsDoctor(operator, {
    ...options,
    inspectTrafficSwitch: () =>
      inspectTrafficSwitchNode({
        layout: { ...layout, serviceUnitFile: path.join(layout.unitDirectory, 'absent') },
        devkitVersion: '1.0.0',
      }),
  });
  expect(healthy.status).toBe('ok');
  expect(healthy.trafficSwitch.findings).toEqual([]);
  const degraded = await hostAppsDoctor(operator, {
    ...options,
    inspectTrafficSwitch: async () => leftover,
  });
  expect(degraded.status).toBe('degraded');
  expect(degraded.trafficSwitch.findings).toEqual(['installed-without-declaration']);
});

test('a switch serving beyond loopback, or on a state it could not trust, is named for each', async () => {
  const root = await roots('switch-inspect-');
  const layout = await layoutIn(root);
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39254' }),
  );
  await mkdir(path.dirname(layout.binary), { recursive: true });
  await writeFile(layout.binary, '');
  await mkdir(path.dirname(layout.controlSocket), { recursive: true });
  const status: TrafficSwitchStatus = {
    schema: 'traffic-switch-status/v1',
    version: '1.0.0',
    pid: 4242,
    startedAt: '2026-12-08T00:00:00.000Z',
    listen: '127.0.0.1:39254',
    stateUnreadable: null,
    services: [],
  };
  const server = Bun.serve({
    unix: layout.controlSocket,
    fetch: () => Response.json(status),
  });
  try {
    const read = () =>
      inspectTrafficSwitchNode({
        layout,
        devkitVersion: '1.0.0',
        socketState: async () => 'active',
        serviceState: async () => ({
          activeState: 'active',
          mainPid: 4242,
          restarts: 0,
        }),
      });
    expect((await read()).findings).toEqual([]);
    status.listen = '0.0.0.0:39254';
    status.stateUnreadable = {
      file: '/var/lib/devkit-switch/state.json',
      preservedAs:
        '/var/lib/devkit-switch/state.json.unreadable-20261208T000000.000000000Z',
      detail: 'state-unreadable: unexpected end of JSON input',
    };
    const report = await read();
    expect(report.findings).toEqual(['listens-beyond-loopback', 'state-unreadable']);
    expect(report.answer).toMatchObject({
      status: 'answering',
      switch: { stateUnreadable: { file: '/var/lib/devkit-switch/state.json' } },
    });
    status.listen = '[::1]:39254';
    status.stateUnreadable = null;
    expect((await read()).findings).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test('a switch systemd restarted three times since its count was set back is crash-looping, however long it has served since', async () => {
  const root = await roots('switch-inspect-');
  const layout = await layoutIn(root);
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39256' }),
  );
  await mkdir(path.dirname(layout.binary), { recursive: true });
  await writeFile(layout.binary, '');
  const read = async (restarts: number, activeState = 'active') => {
    const report = await inspectTrafficSwitchNode({
      layout,
      devkitVersion: '1.0.0',
      socketState: async () => 'active',
      serviceState: async () => ({ activeState, mainPid: 4242, restarts }),
    });
    return [report.restarts, report.findings.includes('crash-looping')];
  };
  /* The count is systemd's as it is: an update, a start and a boot all set it back. */
  expect(await read(TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS - 1)).toEqual([
    TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS - 1,
    false,
  ]);
  expect(await read(TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS)).toEqual([
    TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS,
    true,
  ]);
  /*
   * A loop slower than any window is still one: up and serving now, or reloading during a
   * handover, the finding does not come and go with the moment it is read.
   */
  expect(await read(TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS + 4)).toEqual([
    TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS + 4,
    true,
  ]);
  expect(await read(TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS, 'reloading')).toEqual([
    TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS,
    true,
  ]);
  expect(await read(TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS, 'activating')).toEqual([
    TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS,
    true,
  ]);
});

test('systemd that cannot be asked is a finding, never a healthy switch', async () => {
  const root = await roots('switch-inspect-');
  const layout = await layoutIn(root);
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39258' }),
  );
  await mkdir(path.dirname(layout.binary), { recursive: true });
  await writeFile(layout.binary, '');
  const unasked = async () => {
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-systemctl-failed',
      'systemctl show exited 1',
      'Read systemctl status',
    );
  };
  const service = await inspectTrafficSwitchNode({
    layout,
    devkitVersion: '1.0.0',
    socketState: async () => 'active',
    serviceState: unasked,
  });
  expect(service.restarts).toBeNull();
  expect(service.findings).toContain('systemd-unreadable');
  const sockets = await inspectTrafficSwitchNode({
    layout,
    devkitVersion: '1.0.0',
    socketState: async () => null,
    serviceState: async () => ({
      activeState: 'active',
      mainPid: 4242,
      restarts: 0,
    }),
  });
  expect(sockets.socketActive).toBeNull();
  expect(sockets.findings).toContain('systemd-unreadable');
});

test('a service the node routes to the switch and the switch does not hold as routed is named for each', async () => {
  const root = await roots('switch-inspect-');
  const layout = await layoutIn(root);
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39255' }),
  );
  await mkdir(path.dirname(layout.binary), { recursive: true });
  await writeFile(layout.binary, '');
  await mkdir(path.dirname(layout.controlSocket), { recursive: true });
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
  const status: TrafficSwitchStatus = {
    schema: 'traffic-switch-status/v1',
    version: '1.0.0',
    pid: 4242,
    startedAt: '2026-12-08T00:00:00.000Z',
    listen: '127.0.0.1:39255',
    stateUnreadable: null,
    services: [
      held('shop-production-web', '127.0.0.1:3000'),
      held('shop-production-api', '127.0.0.1:4901'),
      held('shop-production-admin', '127.0.0.1:5000', {
        state: 'paused',
        pausedAt: '2026-12-08T00:00:00.000Z',
        draining: [{ address: '127.0.0.1:5901', inflight: 1, webSockets: 0 }],
      }),
    ],
  };
  const server = Bun.serve({
    unix: layout.controlSocket,
    fetch: () => Response.json(status),
  });
  try {
    const read = (
      expectedServices: (listen: string) => Promise<ExpectedSwitchService[]>,
    ) =>
      inspectTrafficSwitchNode({
        layout,
        devkitVersion: '1.0.0',
        socketState: async () => 'active',
        serviceState: async () => ({ activeState: 'active', mainPid: 4242, restarts: 0 }),
        expectedServices,
      });
    const listens: string[] = [];
    const report = await read(async (listen) => {
      listens.push(listen);
      return [
        { name: 'shop-production-web', route: 'web', target: '127.0.0.1:3000' },
        { name: 'shop-production-api', route: 'api', target: '127.0.0.1:4000' },
        { name: 'shop-production-admin', route: 'admin', target: '127.0.0.1:5000' },
        { name: 'shop-production-docs', route: 'docs', target: '127.0.0.1:6000' },
      ];
    });
    expect(listens).toEqual(['127.0.0.1:39255']);
    expect(report.findings).toEqual([]);
    expect(report.services).toEqual([
      { service: 'shop-production-api', route: 'api', finding: 'switch-target-foreign' },
      {
        service: 'shop-production-admin',
        route: 'admin',
        finding: 'switch-service-paused',
      },
      {
        service: 'shop-production-admin',
        route: 'admin',
        finding: 'switch-target-draining',
      },
      {
        service: 'shop-production-docs',
        route: 'docs',
        finding: 'switch-service-missing',
      },
    ]);
    const unreadable = await read(async () => {
      throw new Error('catalog unreadable');
    });
    expect(unreadable.findings).toEqual(['services-unreadable']);
    expect(unreadable.services).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test('the services a node owes its switch are the routes it installed there, at their deployment ports', async () => {
  const stateRoot = await roots('switch-expected-');
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'shop',
    deploymentId: 'primary',
    environment: 'production',
  };
  const fragment = (routeId: string, upstream: string) => ({
    schema: 'node-route-fragment/v1',
    identity,
    routeId,
    file: `/etc/nginx/devkit/${routeId}.conf`,
    sha256: 'c'.repeat(64),
    exposure: 'public',
    bindAddress: '0.0.0.0',
    domains: [`${routeId}.example.invalid`],
    listeners: [{ port: 80, tls: false }],
    upstream,
    certificate: null,
  });
  await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
  await writeFile(
    path.join(stateRoot, 'runtime', 'routes.json'),
    JSON.stringify({
      schema: 'node-routes/v1',
      revision: 1,
      routes: [
        fragment('web', 'http://127.0.0.1:39256'),
        fragment('api', 'http://127.0.0.1:4000'),
      ],
    }),
  );
  const route = (id: string, port: number) => ({
    id,
    targetId: id,
    domains: [`${id}.example.invalid`],
    listeners: [{ port: 80, tls: false }],
    upstream: `http://127.0.0.1:${port}`,
  });
  await writeFile(
    path.join(stateRoot, 'catalog.json'),
    JSON.stringify({
      schema: 'host-apps-catalog/v1',
      revision: 1,
      deployments: [
        {
          identity,
          runtimeRoot: '/srv/shop',
          targets: ['web', 'api'].map((id) => ({
            id,
            kind: 'systemd',
            unit: `shop-${id}.service`,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 128, cpuPercent: 25 },
          })),
          routes: [route('web', 3000), route('api', 4000)],
          releases: [],
          ownedSystemdTargets: [],
          registeredAt: '2026-12-08T00:00:00.000Z',
        },
      ],
    }),
  );
  /* The route the node sent straight to its process owes the switch nothing. */
  expect(
    await readExpectedSwitchServices({ stateRoot, listen: '127.0.0.1:39256' }),
  ).toEqual([
    {
      name: 'shop-primary-production-web',
      route: 'web',
      target: '127.0.0.1:3000',
      identity,
      targetId: 'web',
      standby: null,
      upstreamAlias: null,
    },
  ]);
});
