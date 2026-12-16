import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireHostTrafficSwitchArchitecture } from '../../../../scripts/traffic-switch.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { TrafficSwitchStatus } from '../src/traffic-switch/contract.ts';
import { observeNodeTrafficSwitch } from '../src/traffic-switch/node-answer.ts';
import {
  applyTrafficSwitchNode,
  type TrafficSwitchArchitecture,
} from '../src/traffic-switch/node-install.ts';
import {
  renderTrafficSwitchControlSocketUnit,
  renderTrafficSwitchServiceUnit,
  renderTrafficSwitchSocketUnit,
  renderTrafficSwitchUnits,
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  type TrafficSwitchNodePolicy,
  TrafficSwitchNodePolicySchema,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import { TrafficSwitchInstallRefusal } from '../src/traffic-switch/node-systemctl.ts';
import { trafficSwitchAssets } from './fixtures/traffic-switch-node.ts';

/*
 * Policy, asset verification and rendered unit contracts for installing the node's traffic switch.
 * Live systemd install, restart and handover runs live in `traffic-switch-node-install-native.test.ts`.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const asset = trafficSwitchAssets(roots);
const foreign = (): TrafficSwitchArchitecture =>
  requireHostTrafficSwitchArchitecture() === 'amd64' ? 'arm64' : 'amd64';

/* Every build this file uses, before any test: a cold build outlasts a test's own bound. */
beforeAll(async () => {
  await Promise.all([asset('signed'), asset('signed', { arch: foreign() })]);
}, 300_000);

async function declaredLayout(root: string, listen: string) {
  const layout = trafficSwitchNodeLayout({ targetRoot: root, unit: 'devkit-switch' });
  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(
    layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen }),
  );
  return layout;
}

async function refusalOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TrafficSwitchInstallRefusal) return error.code;
    throw error;
  }
  throw new Error('the apply was expected to refuse');
}

describe('an asset that is not the signed one for this machine is never installed', () => {
  test('a binary whose sha256 differs from the signed one is refused before anything is written', async () => {
    const root = await roots('traffic-switch-node-');
    const layout = await declaredLayout(root, '127.0.0.1:39250');
    const calls: string[][] = [];
    const genuine = await asset('signed');
    const substituted = path.join(root, 'substituted');
    const bytes = await readFile(genuine.path);
    /* One byte of padding at the end changes: still an executable for this machine, not the signed one. */
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 0xff, bytes.length - 1);
    await writeFile(substituted, bytes);
    expect(
      await refusalOf(
        applyTrafficSwitchNode({
          layout,
          asset: { ...genuine, path: substituted },
          systemctl: async (args) => void calls.push([...args]),
        }),
      ),
    ).toBe('traffic-switch-asset-digest-mismatch');
    expect(calls).toEqual([]);
    for (const file of [
      layout.binary,
      layout.socketUnitFile,
      layout.controlSocketUnitFile,
      layout.serviceUnitFile,
    ])
      expect(await Bun.file(file).exists()).toBeFalse();
  });

  test('a binary built for another architecture is refused though its digest is signed', async () => {
    const root = await roots('traffic-switch-node-');
    const layout = await declaredLayout(root, '127.0.0.1:39251');
    const calls: string[][] = [];
    expect(
      await refusalOf(
        applyTrafficSwitchNode({
          layout,
          asset: await asset('signed', { arch: foreign() }),
          systemctl: async (args) => void calls.push([...args]),
        }),
      ),
    ).toBe('traffic-switch-asset-foreign-architecture');
    expect(calls).toEqual([]);
    expect(await Bun.file(layout.binary).exists()).toBeFalse();
  });

  test('a binary that cannot read the state the node keeps refuses itself before anything is written', async () => {
    const root = await roots('traffic-switch-node-');
    const layout = await declaredLayout(root, '127.0.0.1:39252');
    const calls: string[][] = [];
    await mkdir(path.dirname(layout.stateFile), { recursive: true });
    await writeFile(
      layout.stateFile,
      JSON.stringify({ schema: 'traffic-switch-state/v2', services: [] }),
    );
    expect(
      await refusalOf(
        applyTrafficSwitchNode({
          layout,
          asset: await asset('signed'),
          systemctl: async (args) => void calls.push([...args]),
        }),
      ),
    ).toBe('traffic-switch-self-check-failed');
    expect(calls).toEqual([]);
    for (const file of [
      layout.binary,
      `${layout.binary}.next`,
      layout.socketUnitFile,
      layout.controlSocketUnitFile,
      layout.serviceUnitFile,
    ])
      expect(await Bun.file(file).exists()).toBeFalse();
  });

  test('a node that declares nothing gets nothing, and a declaration without an asset is refused', async () => {
    const root = await roots('traffic-switch-node-');
    const calls: string[][] = [];
    const systemctl = async (args: readonly string[]) => void calls.push([...args]);
    const bare = trafficSwitchNodeLayout({ targetRoot: root });
    expect(
      await applyTrafficSwitchNode({
        layout: bare,
        asset: await asset('signed'),
        systemctl,
      }),
    ).toEqual({ action: 'absent', version: null });
    const declared = await declaredLayout(root, '127.0.0.1:39252');
    expect(
      await refusalOf(
        applyTrafficSwitchNode({ layout: declared, asset: null, systemctl }),
      ),
    ).toBe('traffic-switch-asset-missing');
    expect(calls).toEqual([]);
  });

  test('a declaration the schema refuses is refused by name', async () => {
    const root = await roots('traffic-switch-node-');
    for (const listen of ['80', '0.0.0.0:80', ['127.0.0.1:80', '[::1]:80']]) {
      const layout = trafficSwitchNodeLayout({ targetRoot: root });
      await mkdir(path.dirname(layout.policyFile), { recursive: true });
      await writeFile(
        layout.policyFile,
        JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen }),
      );
      expect(await refusalOf(applyTrafficSwitchNode({ layout, asset: null }))).toBe(
        'traffic-switch-policy-unreadable',
      );
    }
  });
});

test('a declaration names a loopback listen address and only real networks for its targets', () => {
  const accepted = (fields: Record<string, unknown>) =>
    TrafficSwitchNodePolicySchema.safeParse({
      schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
      listen: '127.0.0.1:8080',
      ...fields,
    }).success;
  expect(
    ['127.0.0.1:8080', '127.1.2.3:1', '[::1]:65535'].map((listen) =>
      accepted({ listen }),
    ),
  ).toEqual([true, true, true]);
  expect(
    [
      '0.0.0.0:8080',
      '127.0.0.1',
      '127.999.0.1:80',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '[::]:80',
      'localhost:80',
    ].map((listen) => accepted({ listen })),
  ).toEqual([false, false, false, false, false, false, false]);
  /* One rule: inside a private or link-local range, and no wider than it. */
  const inside = [
    '10.0.0.0/8',
    '10.1.2.3',
    '172.16.0.0/12',
    '192.168.1.0/24',
    '192.168.1.10',
    '100.64.0.0/10',
    '169.254.0.0/16',
    'fc00::/7',
    'fd00::/8',
    'fd12:3456::1',
    'fe80::/10',
    'fe80::1',
  ];
  expect(
    Object.fromEntries(
      inside.map((network) => [network, accepted({ targetNetworks: [network] })]),
    ),
  ).toEqual(Object.fromEntries(inside.map((network) => [network, true])));
  const refused = [
    ':::',
    '10.0.0.0/33',
    'fd00::/129',
    '1.2.3',
    '10.0.0.0/8/8',
    '::1/',
    'any',
    '0.0.0.0/0',
    '::/0',
    '0.0.0.0/7',
    '10.0.0.0/7',
    '172.16.0.0/11',
    'fc00::/6',
    '10.0.0.0/08',
    '010.0.0.1',
    '10.0.0.0/0',
    /* Public, however narrow. */
    '1.0.0.0/8',
    '8.8.8.8',
    '2001:db8::1',
    '2001:db8::/32',
    '0.0.0.0/8',
    /* Mapped IPv4 is IPv6 to the filter, and not a private IPv6 range. */
    '::ffff:0:0/96',
    '::ffff:10.0.0.1',
    /* A zone, which IPAddressAllow= refuses. */
    'fe80::1%eth0',
  ];
  expect(
    Object.fromEntries(
      refused.map((network) => [network, accepted({ targetNetworks: [network] })]),
    ),
  ).toEqual(Object.fromEntries(refused.map((network) => [network, false])));
});

test('the units hold both sockets in systemd and run the switch unprivileged in a sandbox', () => {
  const layout = trafficSwitchNodeLayout();
  const policy: TrafficSwitchNodePolicy = {
    schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
    listen: '127.0.0.1:8080',
    controlGroup: 'deploy',
  };
  const socket = renderTrafficSwitchSocketUnit(layout, policy).split('\n');
  expect(socket).toContain('ListenStream=127.0.0.1:8080');
  expect(socket).toContain('FileDescriptorName=http');
  const control = renderTrafficSwitchControlSocketUnit(layout, policy).split('\n');
  for (const line of [
    'ListenStream=/run/devkit-switch/control.sock',
    'FileDescriptorName=control',
    'SocketGroup=deploy',
    'SocketMode=0660',
  ])
    expect(control).toContain(line);
  expect(
    renderTrafficSwitchControlSocketUnit(layout, {
      schema: policy.schema,
      listen: policy.listen,
    }),
  ).toContain('SocketGroup=root\n');
  const service = renderTrafficSwitchServiceUnit(layout, policy).split('\n');
  for (const line of [
    'Type=notify',
    'ExecStart=/usr/local/lib/stitchdevkit/traffic-switch/devkit-switch --control /run/devkit-switch/control.sock --state %S/devkit-switch/state.json',
    'ExecReload=+/usr/local/lib/stitchdevkit/traffic-switch/devkit-switch handover --control /run/devkit-switch/control.sock',
    'DynamicUser=yes',
    'PrivateUsers=yes',
    'StateDirectory=devkit-switch',
    'CapabilityBoundingSet=',
    'ProtectSystem=strict',
    'StartLimitIntervalSec=0',
  ])
    expect(service).toContain(line);
});

test('a layout under another root asks the control socket under that root, and its units name the runtime socket', async () => {
  const live = trafficSwitchNodeLayout();
  expect(live.controlSocket).toBe('/run/devkit-switch/control.sock');
  expect(live.runtimeControlSocket).toBe('/run/devkit-switch/control.sock');

  const root = await roots('traffic-switch-root-');
  const layout = trafficSwitchNodeLayout({ targetRoot: root });
  expect(layout.controlSocket).toBe(path.join(root, 'run/devkit-switch/control.sock'));
  expect(layout.runtimeControlSocket).toBe('/run/devkit-switch/control.sock');
  const policy: TrafficSwitchNodePolicy = {
    schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
    listen: '127.0.0.1:8080',
  };
  const units = renderTrafficSwitchUnits(layout, policy);
  expect(units.map(({ text }) => text)).toEqual(
    renderTrafficSwitchUnits(live, policy).map(({ text }) =>
      text.replaceAll(live.binary, layout.binary),
    ),
  );
  expect(
    units.find(({ unit }) => unit === 'devkit-switch-control.socket')?.text,
  ).toContain('ListenStream=/run/devkit-switch/control.sock\n');
  expect(units.some(({ text }) => text.includes(layout.controlSocket))).toBe(false);

  await mkdir(path.dirname(layout.policyFile), { recursive: true });
  await writeFile(layout.policyFile, JSON.stringify(policy));
  await mkdir(path.dirname(layout.controlSocket), { recursive: true });
  const status: TrafficSwitchStatus = {
    schema: 'traffic-switch-status/v1',
    version: 'under-the-root',
    pid: 4242,
    startedAt: '2026-12-16T00:00:00.000Z',
    listen: '127.0.0.1:8080',
    stateUnreadable: null,
    services: [],
  };
  const server = Bun.serve({
    unix: layout.controlSocket,
    fetch: () => Response.json(status),
  });
  try {
    expect(await observeNodeTrafficSwitch(layout)).toEqual({
      status: 'answering',
      listen: '127.0.0.1:8080',
      version: 'under-the-root',
      services: [],
    });
  } finally {
    await server.stop(true);
  }
  const silent = await observeNodeTrafficSwitch(layout);
  expect(silent.status).toBe('silent');
  expect(silent.status === 'silent' && silent.detail).toStartWith(
    `${layout.controlSocket}: `,
  );
});
