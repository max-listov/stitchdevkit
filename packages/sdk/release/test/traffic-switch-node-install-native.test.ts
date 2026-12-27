import { beforeAll, expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import { applyTrafficSwitchNode } from '../src/traffic-switch/node-install.ts';
import {
  createGithubSwitchNode,
  startSignedGithubSwitchRelease,
  verifiedProof,
} from './fixtures/github-release-switch.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import {
  countingTarget,
  installedProbeNode,
  postLoad,
  probeNode,
  serviceProperty,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

/*
 * The node installs its traffic switch from the release asset, and the property the switch exists
 * for holds through the installer: a restart while systemd keeps the socket, and an update that
 * hands the sockets to the new binary, under load, fail no request.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const CLIENTS = 32;
const RESTARTS = 3;
const asset = trafficSwitchAssets(roots);

beforeAll(async () => {
  await Promise.all([asset('first'), asset('second')]);
}, 300_000);

nativeTest(
  'the node installs the switch from its asset, restarts and updates it under load without an error and removes it',
  async () => {
    const started = performance.now();
    const node = await installedProbeNode(roots, await asset('first'));
    const { layout, port, unit } = node;
    const target = countingTarget();
    let load: ReturnType<typeof postLoad> | null = null;
    try {
      expect(node.installed).toEqual({
        action: 'installed',
        version: 'first',
      });
      const client = trafficSwitchClient({ socketPath: layout.controlSocket });
      /* What apps doctor reads: declared, installed, both sockets held, answering its version. */
      const report = await inspectTrafficSwitchNode({ layout, devkitVersion: 'first' });
      expect({
        findings: report.findings,
        socketActive: report.socketActive,
        binaryVersion: report.binaryVersion,
        answer: report.answer.status,
      }).toEqual({
        findings: [],
        socketActive: true,
        binaryVersion: 'first',
        answer: 'answering',
      });
      /* The service runs as systemd's dynamic user, not as root. */
      const uid = /^Uid:\s+(\d+)/m.exec(
        await readFile(`/proc/${await serviceProperty(unit, 'MainPID')}/status`, 'utf8'),
      );
      expect(Number(uid?.[1])).toBeGreaterThan(0);
      await client.deploy('shop', {
        target: `127.0.0.1:${target.port}`,
        health: { timeoutMs: 5000 },
      });
      load = postLoad(`http://127.0.0.1:${port}/`, CLIENTS, 60_000);
      await load.progress(500);
      for (let restart = 0; restart < RESTARTS; restart++) {
        await runProcess(['systemctl', 'restart', `${unit}.service`], '/');
        await load.progress(500);
      }
      expect(
        await applyTrafficSwitchNode({ layout, asset: await asset('second') }),
      ).toEqual({
        action: 'updated',
        version: 'second',
      });
      await load.progress(500);
      const seen = await load.stop();
      load = null;
      expect({ bad: seen.bad, errors: seen.errors }).toEqual({ bad: 0, errors: {} });
      expect(seen.ids.filter((id) => target.seen.get(id) !== 1)).toEqual([]);
      const status = await client.status();
      expect(status.services.map((service) => service.target.address)).toEqual([
        `127.0.0.1:${target.port}`,
      ]);
      expect(
        await applyTrafficSwitchNode({ layout, asset: await asset('second') }),
      ).toEqual({
        action: 'unchanged',
        version: 'second',
      });

      await writeNodeSettings(layout.settingsDirectory, { 'traffic-switch': undefined });
      expect(
        await applyTrafficSwitchNode({ layout, asset: await asset('second') }),
      ).toEqual({
        action: 'removed',
        version: null,
      });
      for (const file of [
        layout.binary,
        layout.socketUnitFile,
        layout.controlSocketUnitFile,
        layout.serviceUnitFile,
      ])
        expect(await Bun.file(file).exists()).toBeFalse();
      expect(
        (await inspectTrafficSwitchNode({ layout, devkitVersion: 'second' })).answer,
      ).toEqual({ status: 'not-asked' });
      expect(
        await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' }).then(
          () => 'answered',
          () => 'refused',
        ),
      ).toBe('refused');
      console.log(
        `traffic switch node install: ${seen.ok} requests across ${RESTARTS} restarts and one update, 0 failed, ${Math.round(performance.now() - started)} ms`,
      );
    } finally {
      await load?.stop();
      target.stop();
      await node.remove();
    }
  },
  300_000,
);

nativeTest(
  'a port taken between its choice and the install is a new attempt on another port, not a red test',
  async () => {
    const taken = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      const node = await installedProbeNode(roots, await asset('first'), {}, taken.port);
      try {
        expect(node.installed).toEqual({ action: 'installed', version: 'first' });
        expect(node.port).not.toBe(taken.port);
        const status = await trafficSwitchClient({
          socketPath: node.layout.controlSocket,
        }).status();
        expect(status.listen).toBe(`127.0.0.1:${node.port}`);
      } finally {
        await node.remove();
      }
    } finally {
      taken.stop(true);
    }
  },
  120_000,
);

nativeTest(
  'runNodeUpdate installs, keeps and removes a real declared switch when DevKit is already at the latest version',
  async () => {
    const version = '9.2.0';
    const built = await asset(version);
    const bytes = new Uint8Array(await readFile(built.path));
    const release = await startSignedGithubSwitchRelease({
      roots,
      version,
      signedSwitch: bytes,
    });
    const probe = await probeNode(roots);
    try {
      const node = await createGithubSwitchNode({
        roots,
        installedVersion: version,
        publicKeyFile: release.publicKeyFile,
        apiBaseUrl: release.apiBaseUrl,
      });
      const before = await inspectTrafficSwitchNode({
        layout: probe.layout,
        devkitVersion: version,
      });
      expect(before.findings).toContain('not-installed');

      const installed = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        verify: async () => verifiedProof(version),
        trafficSwitch: { layout: probe.layout },
      });
      expect(installed.status).toBe('updated');
      expect(release.requested).not.toContain(`/assets/${release.archiveName}`);

      const after = await inspectTrafficSwitchNode({
        layout: probe.layout,
        devkitVersion: version,
      });
      expect(after.findings).toEqual([]);
      expect(after.answer.status).toBe('answering');

      release.requested.length = 0;
      const again = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        verify: async () => verifiedProof(version),
        trafficSwitch: { layout: probe.layout },
      });
      expect(again.status).toBe('current');
      expect(release.requested).not.toContain(`/assets/${release.switchName}`);

      await writeNodeSettings(probe.layout.settingsDirectory, {
        'traffic-switch': undefined,
      });
      release.requested.length = 0;
      const removed = await runNodeUpdate({
        platform: 'linux',
        targetRoot: node.targetRoot,
        homeDirectory: node.homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        verify: async () => verifiedProof(version),
        trafficSwitch: { layout: probe.layout },
      });
      expect(removed.status).toBe('updated');
      expect(removed.detail).toContain('traffic-switch: removed');
      expect(release.requested).not.toContain(`/assets/${release.switchName}`);
      expect(
        (await inspectTrafficSwitchNode({ layout: probe.layout, devkitVersion: version }))
          .answer,
      ).toEqual({ status: 'not-asked' });
    } finally {
      release.close();
      await probe.remove();
    }
  },
  180_000,
);
