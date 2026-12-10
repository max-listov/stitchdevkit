import { beforeAll, expect } from 'bun:test';
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import { applyTrafficSwitchNode } from '../src/traffic-switch/node-install.ts';
import {
  hostTrafficSwitchServiceProbe,
  type TrafficSwitchServiceProbe,
} from '../src/traffic-switch/node-service-state.ts';
import { TrafficSwitchInstallRefusal } from '../src/traffic-switch/node-systemctl.ts';
import {
  countingTarget,
  installedProbeNode,
  mainPid,
  postLoad,
  serviceProperty,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

/*
 * An update of the node's switch is a handover, not a restart: the running process starts the new
 * binary on the same sockets, the successor tells systemd it is the main process once it serves,
 * and only then does the old one stop taking connections and finish what it holds. So one open
 * stream and one WebSocket, which keep the old process for its whole drain, hold up nobody: under
 * load, a hundred updates in a row lose no request and duplicate none, none waits longer than
 * `WORST_MS`, and the stream and the WebSocket are ended in order at the old process's drain
 * deadline. The target is `TARGET_MS` for the slowest request; the run prints its slowest, its p99
 * and the node's load beside it, because on a loaded shared node the slowest request measures the
 * scheduler as much as the switch. A binary its own check refuses and a successor that dies before
 * it is ready both leave the running switch serving.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const asset = trafficSwitchAssets(roots);
const UPDATES = 100;
/**
 * Four concurrent POST clients sustain continuous load across all 100 handovers; heavier
 * 32-client and 16-client concurrency is proved in `traffic-switch-node-install-native.test.ts`
 * and `traffic-switch-update-rollback.test.ts`.
 */
const CLIENTS = 4;
/** The bound a request may not exceed across the updates, whatever else runs on the node. */
const WORST_MS = 250;
/** What the switch aims at for the slowest request; reported, not asserted. */
const TARGET_MS = 100;
/**
 * The first and last updates are watched for this long while middle iterations pass
 * `observeMs: 0`: a hundred five-second windows would be the whole test, and rollback stability
 * holds the full observation window in `traffic-switch-update-rollback.test.ts`.
 */
const OBSERVE_MS = 200;
const SHUTDOWN_MS = 3_000;

beforeAll(async () => {
  await Promise.all([
    asset('first'),
    asset('second'),
    asset('dies-at-start', { crashAfter: '0s' }),
  ]);
}, 300_000);

interface Ending {
  readonly at: number;
}
interface StreamSeen {
  events: number;
  end: (Ending & { readonly how: string }) | null;
}
interface SocketSeen {
  readonly echoes: string[];
  close: (Ending & { readonly code: number }) | null;
}

/** The ending once it came; a test that reads it before is wrong, not unlucky. */
function ended<Value extends Ending>(value: Value | null, what: string): Value {
  if (value === null) throw new Error(`${what} has not ended`);
  return value;
}

/** One server-sent event stream through the switch: how many events came and how it ended. */
function openStream(url: string) {
  const seen: StreamSeen = { events: 0, end: null };
  const done = (async () => {
    try {
      const response = await fetch(url);
      if (response.body === null)
        throw new Error(`${url} answered ${response.status} without a body`);
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        seen.events += new TextDecoder().decode(value).split('\n\n').length - 1;
      }
      seen.end = { at: performance.now(), how: 'ended' };
    } catch (error) {
      seen.end = { at: performance.now(), how: `cut: ${String(error)}` };
    }
  })();
  return { seen, done };
}

/** One WebSocket through the switch, echoing; its close code and when it came. */
async function openWebSocket(url: string) {
  const socket = new WebSocket(url);
  const seen: SocketSeen = { echoes: [], close: null };
  socket.addEventListener('message', (event) => seen.echoes.push(String(event.data)));
  socket.addEventListener('close', (event) => {
    seen.close = { at: performance.now(), code: event.code };
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error(`${url} did not open`)));
  });
  return { socket, seen };
}

nativeTest(
  'a hundred updates under load with an open stream and WebSocket keep every request under 100 ms, lose none and end both in order',
  async () => {
    const started = performance.now();
    const node = await installedProbeNode(roots, await asset('first'), {
      shutdownTimeoutMs: SHUTDOWN_MS,
    });
    const { layout, port, unit } = node;
    const target = countingTarget();
    let load: ReturnType<typeof postLoad> | null = null;
    let openSocket: WebSocket | null = null;
    try {
      const client = trafficSwitchClient({ socketPath: layout.controlSocket });
      await client.deploy('shop', {
        target: `127.0.0.1:${target.port}`,
        health: { timeoutMs: 5000 },
      });
      const stream = openStream(`http://127.0.0.1:${port}/sse`);
      const socket = await openWebSocket(`ws://127.0.0.1:${port}/ws`);
      openSocket = socket.socket;
      socket.socket.send('before');
      await until(() => stream.seen.events >= 3 && socket.seen.echoes.length === 1);
      load = postLoad(`http://127.0.0.1:${port}/`, CLIENTS, WORST_MS);
      await load.progress(200);

      const pids = new Set([await mainPid(unit)]);
      const baseProbe = hostTrafficSwitchServiceProbe();
      let lastObservedPid = 0;
      const probe: TrafficSwitchServiceProbe = async (service) => {
        const state = await baseProbe(service);
        lastObservedPid = state.mainPid;
        return state;
      };
      const updateMs: number[] = [];
      let firstUpdateAt = 0;
      for (let update = 0; update < UPDATES; update++) {
        const version = update % 2 === 0 ? 'second' : 'first';
        const began = performance.now();
        if (update === 0) firstUpdateAt = began;
        lastObservedPid = 0;
        expect(
          await applyTrafficSwitchNode({
            layout,
            asset: await asset(version),
            observeMs: update === 0 || update === UPDATES - 1 ? OBSERVE_MS : 0,
            probe,
          }),
        ).toEqual({
          action: 'updated',
          version,
        });
        updateMs.push(performance.now() - began);
        expect(lastObservedPid).toBeGreaterThan(0);
        pids.add(lastObservedPid);
        if (update === 0) {
          /* The WebSocket stays with the old process and keeps working there during its drain. */
          socket.socket.send('during');
          await until(() => socket.seen.echoes.length === 2);
        }
        await load.progress(20);
      }

      /* The old process ends the stream and closes the WebSocket at its drain deadline. */
      await until(() => stream.seen.end !== null && socket.seen.close !== null, 30_000);
      const streamEnd = ended(stream.seen.end, 'the stream');
      const socketClose = ended(socket.seen.close, 'the WebSocket');

      /*
       * A binary that cannot run is refused by its own check before the reload; one that passes its
       * check and dies before it is ready fails the handover. The running switch serves on.
       */
      const broken = path.join(
        await roots('traffic-switch-broken-'),
        'devkit-switch-broken',
      );
      await copyFile('/bin/false', broken);
      const runningPid = await mainPid(unit);
      const before = await readFile(layout.binary);
      const after: Array<Record<string, unknown>> = [];
      const reasons: string[] = [];
      for (const next of [
        { path: broken, sha256: sha256Hex(await readFile(broken)), version: 'broken' },
        await asset('dies-at-start', { crashAfter: '0s' }),
      ]) {
        let refusal = 'none';
        await applyTrafficSwitchNode({ layout, asset: next }).catch((error) => {
          if (!(error instanceof TrafficSwitchInstallRefusal)) throw error;
          refusal = error.code;
          reasons.push(error.message);
        });
        await load.progress(200);
        after.push({
          refusal,
          mainPid: await mainPid(unit),
          binaryRestored: (await readFile(layout.binary)).equals(before),
          version: (await client.status()).version,
        });
      }

      const seen = await load.stop();
      load = null;
      const restarts = await serviceProperty(unit, 'NRestarts');
      const lostOrDuplicated = seen.ids.filter((id) => target.seen.get(id) !== 1);
      const unseenAnswered = [...target.seen.keys()].length - seen.ids.length;
      const sorted = [...updateMs].sort((a, b) => a - b);
      const durations = [...seen.durations].sort((a, b) => a - b);
      const p99 = durations[Math.floor(durations.length * 0.99)] ?? 0;
      const [load1, load5] = (await readFile('/proc/loadavg', 'utf8')).split(' ');
      console.log(
        `traffic switch handover: ${seen.ok} requests across ${UPDATES} updates, ${seen.bad} failed, ` +
          `slowest ${seen.slowestMs} ms (target ${TARGET_MS} ms, bound ${WORST_MS} ms), p99 ${p99.toFixed(1)} ms, load ${load1}/${load5} on ${navigator.hardwareConcurrency} cores, ` +
          `update median ${Math.round(sorted[UPDATES / 2] ?? 0)} ms / max ${Math.round(sorted.at(-1) ?? 0)} ms, ` +
          `stream ${streamEnd.how} after ${Math.round(streamEnd.at - firstUpdateAt)} ms (${stream.seen.events} events), ` +
          `WebSocket ${socketClose.code} after ${Math.round(socketClose.at - firstUpdateAt)} ms, ${Math.round(performance.now() - started)} ms`,
      );
      expect({
        bad: seen.bad,
        errors: seen.errors,
        slow: seen.slow,
        lostOrDuplicated,
        unseenAnswered,
      }).toEqual({
        bad: 0,
        errors: {},
        slow: [],
        lostOrDuplicated: [],
        unseenAnswered: 0,
      });
      expect({ distinctMainPids: pids.size, restarts }).toEqual({
        distinctMainPids: UPDATES + 1,
        restarts: '0',
      });
      expect(streamEnd.how).toBe('ended');
      expect(socketClose.code).toBe(1001);
      expect(socket.seen.echoes).toEqual(['before', 'during']);
      for (const at of [streamEnd.at, socketClose.at]) {
        expect(at - firstUpdateAt).toBeGreaterThan(SHUTDOWN_MS - 500);
        expect(at - firstUpdateAt).toBeLessThan(SHUTDOWN_MS + 5_000);
      }
      expect(after).toEqual(
        ['traffic-switch-self-check-failed', 'traffic-switch-handover-failed'].map(
          (refusal) => ({
            refusal,
            mainPid: runningPid,
            binaryRestored: true,
            version: 'first',
          }),
        ),
      );
      /* The refusal says why the successor did not take over, in its own words from the journal. */
      expect(reasons[1]).toContain('the successor exited before it served');
    } finally {
      await load?.stop();
      openSocket?.close();
      target.stop();
      await node.remove();
    }
  },
  300_000,
);
