import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { stopProcessGroup } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildTrafficSwitch,
  startTrafficSwitch,
} from '../../../../test/fixtures/traffic-switch-binary.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';

/*
 * A pause can hold thousands of requests; the resume releases them no wider than the service's
 * connection ceiling, so neither the target nor the switch takes them all at once. Ten thousand
 * held connections are opened as raw sockets, because a fetch client queues its own requests
 * beyond a few hundred and would never fill the pause.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const HELD = 10_000;
const CEILING = 64;
/**
 * The resident peak the switch may reach with HELD requests held and then released. Measured: about
 * 165 MB held (a server connection costs some 16 KiB) and 305 MB at the peak, which is the garbage
 * collector's headroom over that; released all at once, without the ceiling, the peak was 579 MB.
 */
const PEAK_RSS_MB = 400;

async function memory(pid: number): Promise<{ rssMb: number; peakMb: number }> {
  const status = await readFile(`/proc/${pid}/status`, 'utf8');
  const kb = (field: string) =>
    Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(status)?.[1]);
  return {
    rssMb: Math.round(kb('VmRSS') / 1024),
    peakMb: Math.round(kb('VmHWM') / 1024),
  };
}

test('a resume of ten thousand held requests reaches the target no wider than its ceiling, in bounded memory', async () => {
  const root = await roots('traffic-switch-ceiling-');
  const started = await startTrafficSwitch(await buildTrafficSwitch(root), root);
  const pid = started.process.pid;
  let concurrent = 0;
  let peak = 0;
  const target = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch() {
      concurrent++;
      peak = Math.max(peak, concurrent);
      // sleeps: the time the target takes to answer, so released requests overlap at the target.
      await Bun.sleep(20);
      concurrent--;
      return new Response('A');
    },
  });
  const answers: Record<string, number> = {};
  const sockets: Array<{ end(): void }> = [];
  try {
    const client = trafficSwitchClient({ socketPath: started.controlSocket });
    await client.deploy('shop', {
      target: `127.0.0.1:${target.port}`,
      maxConnections: CEILING,
      health: { timeoutMs: 5000 },
    });
    const idle = await memory(pid);
    await client.pause('shop', { maxQueued: HELD, waitTimeoutMs: 120_000 });
    const [host, port] = [
      started.address.slice(0, started.address.lastIndexOf(':')),
      Number(started.address.slice(started.address.lastIndexOf(':') + 1)),
    ];
    let answered = 0;
    for (let index = 0; index < HELD; index++) {
      let text = '';
      sockets.push(
        await Bun.connect({
          hostname: host,
          port,
          socket: {
            open(socket) {
              socket.write('GET / HTTP/1.1\r\nHost: shop\r\nConnection: close\r\n\r\n');
            },
            data(_socket, chunk) {
              text += chunk.toString();
            },
            close() {
              const status =
                text.slice(0, text.indexOf('\r\n')) || 'closed without an answer';
              answers[status] = (answers[status] ?? 0) + 1;
              answered++;
            },
          },
        }),
      );
    }
    await until(
      async () => (await client.status()).services[0]?.queued === HELD,
      60_000,
      `${HELD} requests held by the pause`,
    );
    const held = await memory(pid);
    await client.resume('shop', {});
    await until(() => answered === HELD, 120_000, `${HELD} answers`);
    const released = await memory(pid);
    console.log(
      `traffic switch resume ceiling: ${HELD} held, resident ${idle.rssMb} MB idle, ${held.rssMb} MB held, ` +
        `peak ${released.peakMb} MB; at most ${peak} at the target at once (ceiling ${CEILING})`,
    );
    expect(answers).toEqual({ 'HTTP/1.1 200 OK': HELD });
    expect(peak).toBeLessThanOrEqual(CEILING);
    expect(released.peakMb).toBeLessThan(PEAK_RSS_MB);
  } finally {
    for (const socket of sockets) socket.end();
    target.stop(true);
    await stopProcessGroup(started.process);
  }
}, 300_000);
