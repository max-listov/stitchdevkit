import { beforeAll, expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import { applyTrafficSwitchNode } from '../src/traffic-switch/node-install.ts';
import { hostTrafficSwitchJournal } from '../src/traffic-switch/node-systemctl.ts';
import {
  countingTarget,
  installedProbeNode,
  mainPid,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

/*
 * A paused service holds a traffic-switch handover back until it resumes, and a switch killed
 * between busy retries comes back from the binary it was running rather than the pending update.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const asset = trafficSwitchAssets(roots);
const OBSERVE_MS = 200;

beforeAll(async () => {
  await Promise.all([asset('first'), asset('second')]);
}, 300_000);

nativeTest(
  'a paused service holds handover until resume, and a switch killed during that wait restarts from its prior binary',
  async () => {
    const node = await installedProbeNode(roots, await asset('first'));
    const { layout, unit } = node;
    const target = countingTarget();
    try {
      const client = trafficSwitchClient({ socketPath: layout.controlSocket });
      await client.deploy('shop', {
        target: `127.0.0.1:${target.port}`,
        health: { timeoutMs: 5000 },
      });

      /* A paused service holds the handover back: the update asks again and goes on after the resume. */
      await client.pause('shop');
      const pausedAt = performance.now();
      const updating = applyTrafficSwitchNode({
        layout,
        asset: await asset('second'),
        observeMs: OBSERVE_MS,
      });
      // sleeps: the time the paused service holds the update back before it is resumed.
      await Bun.sleep(2_000);
      await client.resume('shop');
      expect(await updating).toEqual({ action: 'updated', version: 'second' });
      const heldMs = Math.round(performance.now() - pausedAt);
      expect(heldMs).toBeGreaterThan(2_000);
      console.log(
        `traffic switch handover: an update during a pause waited ${heldMs} ms and went on after the resume`,
      );

      /*
       * A switch that falls while the update waits for a pause comes back from the binary it ran:
       * between two asks the new binary is not on disk, so systemd restarts what ran before, and
       * the update goes on after the resume. The update is held in its wait, at its second ask,
       * while the running process is killed and systemd starts it again.
       */
      await client.pause('shop');
      const host = hostTrafficSwitchJournal();
      let asks = 0;
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inWait = () => {};
      const waiting = new Promise<void>((resolve) => {
        inWait = resolve;
      });
      const updatingBack = applyTrafficSwitchNode({
        layout,
        asset: await asset('first'),
        observeMs: OBSERVE_MS,
        journal: {
          mark: async (service) => {
            asks++;
            if (asks === 2) {
              inWait();
              await released;
            }
            return await host.mark(service);
          },
          after: host.after,
        },
      });
      await waiting;
      const fallenPid = await mainPid(unit);
      const onDiskInWait = (await readFile(layout.binary)).equals(
        await readFile((await asset('second')).path),
      );
      process.kill(fallenPid, 'SIGKILL');
      const versionAfterFall = await untilRead(
        async () => {
          const pid = await mainPid(unit);
          if (pid === 0 || pid === fallenPid) return null;
          // tolerates: a switch systemd is still starting, which is read again.
          return await client.status().then(
            (status) => status.version,
            () => null,
          );
        },
        (version) => version !== null,
        30_000,
        'the killed switch started again by systemd',
      );
      release();
      await client.resume('shop');
      expect(await updatingBack).toEqual({ action: 'updated', version: 'first' });
      expect({ onDiskInWait, versionAfterFall }).toEqual({
        onDiskInWait: true,
        versionAfterFall: 'second',
      });
    } finally {
      target.stop();
      await node.remove();
    }
  },
  300_000,
);
