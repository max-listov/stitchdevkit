import { expect, test } from 'bun:test';
import path from 'node:path';
import { stopProcessGroup } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildTrafficSwitch,
  startTrafficSwitch,
} from '../../../../test/fixtures/traffic-switch-binary.ts';
import {
  TrafficSwitchFailure,
  TrafficSwitchRefusal,
  trafficSwitchClient,
} from '../src/traffic-switch/client.ts';

/*
 * The client is proved against the switch built from its own source, not against a double: every
 * answer it parses here is one the Go side wrote.
 */

const roots = temporaryRoots({ lifetime: 'file' });
let built: Promise<string> | undefined;
const binary = async () => {
  built ??= roots('traffic-switch-build-').then((root) => buildTrafficSwitch(root));
  return built;
};

function target(name: string, healthy = true) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) =>
      new URL(request.url).pathname === '/health' && !healthy
        ? new Response('starting', { status: 503 })
        : new Response(name),
  });
}

async function refusalOf(call: Promise<unknown>): Promise<TrafficSwitchRefusal> {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof TrafficSwitchRefusal))
    throw new Error(`expected a refusal, got ${error}`);
  return error;
}

test('deploy, pause, resume, status and remove round-trip through the real switch', async () => {
  const root = await roots('traffic-switch-client-');
  const started = await startTrafficSwitch(await binary(), root);
  const first = target('A');
  const second = target('B');
  try {
    const client = trafficSwitchClient({ socketPath: started.controlSocket });
    const routed = await client.deploy('shop', {
      target: `127.0.0.1:${first.port}`,
      hosts: ['shop.example.com'],
      health: { path: '/health', timeoutMs: 3000 },
    });
    expect(routed).toMatchObject({
      operation: 'deploy',
      switched: false,
      previous: null,
    });

    const switched = await client.deploy('shop', {
      target: `127.0.0.1:${second.port}`,
      hosts: ['shop.example.com'],
      health: { path: '/health', timeoutMs: 3000 },
      drainTimeoutMs: 1000,
    });
    expect(switched.switched).toBe(true);
    expect(switched.previous).toBe(`127.0.0.1:${first.port}`);
    expect(switched.drain).toMatchObject({ forced: 0 });

    const served = await fetch(`http://${started.address}/`, {
      headers: { host: 'shop.example.com' },
    });
    expect(await served.text()).toBe('B');

    const paused = await client.pause('shop', { waitTimeoutMs: 2000 });
    expect(paused.drain.target).toBe(`127.0.0.1:${second.port}`);
    const status = await client.status();
    expect(status.version).toBe('test');
    expect(status.services).toHaveLength(1);
    expect(status.services[0]).toMatchObject({
      name: 'shop',
      hosts: ['shop.example.com'],
      state: 'paused',
      counters: { requests: 1, failures: 0 },
    });
    expect(status.services[0]?.lastSwitchAt).not.toBeNull();

    const resumed = await client.resume('shop', {
      health: { path: '/health', timeoutMs: 2000 },
    });
    expect(resumed.operation).toBe('resume');
    const removed = await client.remove('shop', { drainTimeoutMs: 500 });
    expect(removed.drain?.target).toBe(`127.0.0.1:${second.port}`);
    expect((await client.status()).services).toEqual([]);
  } finally {
    first.stop(true);
    second.stop(true);
    await stopProcessGroup(started.process);
  }
}, 120_000);

test('a refusal of the switch arrives typed by its code and action', async () => {
  const root = await roots('traffic-switch-refusal-');
  const started = await startTrafficSwitch(await binary(), root);
  const sick = target('sick', false);
  try {
    const client = trafficSwitchClient({ socketPath: started.controlSocket });
    const unhealthy = await refusalOf(
      client.deploy('shop', {
        target: `127.0.0.1:${sick.port}`,
        health: { path: '/health', timeoutMs: 300, intervalMs: 50 },
      }),
    );
    expect(unhealthy.code).toBe('candidate-unhealthy');
    expect(unhealthy.status).toBe(422);
    expect(unhealthy.action.length).toBeGreaterThan(0);

    const missing = await refusalOf(client.pause('nothing'));
    expect([missing.code, missing.status]).toEqual(['service-not-found', 404]);

    const serverSide = await refusalOf(
      client.deploy('Bad Name', { target: '127.0.0.1:1' }),
    );
    expect([serverSide.code, serverSide.status]).toEqual(['invalid-request', 400]);

    const local = await refusalOf(client.deploy('shop', { target: 'no-port' }));
    expect(local.code).toBe('invalid-request');
  } finally {
    sick.stop(true);
    await stopProcessGroup(started.process);
  }
}, 120_000);

test('a switch that is not running is a failure named unreachable, not a refusal', async () => {
  const root = await roots('traffic-switch-absent-');
  const client = trafficSwitchClient({ socketPath: path.join(root, 'control.sock') });
  const error = await client.status().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof TrafficSwitchFailure))
    throw new Error(`expected a failure, got ${error}`);
  expect(error.code).toBe('traffic-switch-unreachable');
});
