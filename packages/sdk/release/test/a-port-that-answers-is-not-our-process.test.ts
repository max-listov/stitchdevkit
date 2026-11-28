import { afterEach, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import {
  classifyListenerOwnership,
  probeLocalPort,
} from '../src/node/local-port-ownership.ts';
import { waitForProjectRunReadiness } from '../src/run/project/project-run-process.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

/*
 * The whole file is one negative control. A `connect` that succeeds proves the port
 * answers, and this suite plants a listener that is deliberately NOT ours so that
 * every claim of readiness has to survive the one case that used to pass it: an
 * orphaned fixture still holding the reservation range.
 */

const planted: Bun.Subprocess[] = [];
const listeningPorts = new Set<number>();
const quietConnections: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const port of listeningPorts) {
    await until(async () => (await probeLocalPort(port)) === 'free', 5_000);
  }
  listeningPorts.clear();
});
const tempRoot = temporaryRoots();

async function ownProcessGroup(): Promise<number> {
  const record = await readFile(`/proc/${process.pid}/stat`, 'utf8');
  const group = record.slice(record.lastIndexOf(') ') + 2).split(' ')[2];
  if (group === undefined) throw new Error('this process has a group');
  return Number(group);
}

/** A listener in its own process group — someone else's, from our side. */
async function plantForeignListener(): Promise<{ port: number; group: number }> {
  const ready = path.join(await tempRoot('listener-port-'), 'issued-port');
  const child = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('not ours') }); await Bun.write(${JSON.stringify(ready)}, String(server.port));`,
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' },
  );
  planted.push(child);
  const port = await untilRead(
    async () => {
      if (child.exitCode !== null)
        throw new Error(
          `Foreign listener exited ${child.exitCode} before reporting its bound port`,
        );
      if (!(await Bun.file(ready).exists())) return null;
      const issued = Number(await Bun.file(ready).text());
      return Number.isInteger(issued) && issued > 0 && issued <= 65535 ? issued : null;
    },
    (issued) => issued !== null,
    10_000,
    'the foreign listener came up',
  );
  if (port === null) throw new Error('listener did not report its bound port');
  listeningPorts.add(port);
  await until(async () => (await probeLocalPort(port)) === 'occupied');
  return { port, group: child.pid };
}

/** A kernel-owned TCP client port cannot be reissued while remaining non-listening. */
async function quietPort(): Promise<number> {
  const server = createServer((socket) => socket.resume());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null)
    throw new Error('TCP fixture has no address');
  const client = createConnection({ port: address.port, host: '127.0.0.1' });
  quietConnections.push(async () => {
    client.destroy();
    server.close();
    await once(server, 'close');
  });
  await once(client, 'connect');
  const port = client.localPort;
  if (!port) throw new Error('TCP client has no allocated port');
  return port;
}

/** A test that plants listeners ends them itself, before it returns. */
function listenerTest(name: string, body: () => Promise<void>, timeoutMs: number) {
  test(
    name,
    async () => {
      try {
        await body();
      } finally {
        await Promise.all([
          ...quietConnections.splice(0).map((close) => close()),
          ...planted.splice(0).map((listener) => stopProcessGroup(listener)),
        ]);
      }
    },
    timeoutMs,
  );
}

describe('a port that answers is not the same fact as our process answering', () => {
  listenerTest(
    'the kernel names the holder of a listening socket, by process group',
    async () => {
      const { port, group } = await plantForeignListener();
      expect(await probeLocalPort(port)).toBe('occupied');
      /* Positive control: read against its own group, the very same socket is ours. */
      expect(await classifyListenerOwnership({ port, processGroupId: group })).toBe(
        'ours',
      );
      expect(
        await classifyListenerOwnership({
          port,
          processGroupId: await ownProcessGroup(),
        }),
      ).toBe('foreign');
      const absent = await quietPort();
      expect(
        await classifyListenerOwnership({ port: absent, processGroupId: group }),
      ).toBe('absent');
      expect(await probeLocalPort(absent)).toBe('free');
    },
    20_000,
  );

  listenerTest(
    'a foreign listener refuses readiness instead of satisfying it',
    async () => {
      const { port, group } = await plantForeignListener();
      /*
       * This is the measured false green. Before the owner was part of the question,
       * this call returned true — and a command named `never-ready` was reported as
       * `started` because somebody else's server answered its port.
       */
      expect(
        await waitForProjectRunReadiness({
          port,
          timeoutMs: 2_000,
          owner: { processGroupId: await ownProcessGroup() },
        }),
      ).toEqual({ status: 'foreign-listener' });

      /* Positive control: the same port, the same socket, asked for its real owner. */
      expect(
        await waitForProjectRunReadiness({
          port,
          timeoutMs: 2_000,
          owner: { processGroupId: group },
        }),
      ).toEqual({ status: 'ready', ownership: 'ours' });
    },
    20_000,
  );

  listenerTest(
    'a silent port times out, and an owner-less caller is told the answer is unverified',
    async () => {
      expect(
        await waitForProjectRunReadiness({
          port: await quietPort(),
          timeoutMs: 200,
          owner: { processGroupId: await ownProcessGroup() },
        }),
      ).toEqual({ status: 'timeout' });

      const { port, group } = await plantForeignListener();
      expect(group).toBeGreaterThan(0);
      /* No owner, no ownership: the old contract still answers, and it says which. */
      expect(await waitForProjectRunReadiness({ port, timeoutMs: 2_000 })).toEqual({
        status: 'ready',
        ownership: 'unverified',
      });
    },
    20_000,
  );

  listenerTest(
    'a reservation refuses a port that already has a listener, and names it',
    async () => {
      const { port } = await plantForeignListener();
      const root = await tempRoot('devkit-port-owner-');
      const identity = ReleaseObservationIdentitySchema.parse({
        schemaVersion: 1,
        projectId: 'fixture',
        deploymentId: 'fixture-dev',
        environment: 'development',
      });
      const refused = await reserveFixtureDeploymentPort({
        stateRoot: root,
        identity,
        variable: 'PORT',
        range: { from: port, to: port },
        probe: probeLocalPort,
      });
      expect(refused).toEqual({ status: 'port-occupied', ports: [port] });

      /*
       * The refusal is about the listener, not the range width: a quiet
       * port of the same width reserves normally under the same probe.
       */
      const quiet = await quietPort();
      const reserved = await reserveFixtureDeploymentPort({
        stateRoot: root,
        identity,
        variable: 'ADMIN_PORT',
        range: { from: quiet, to: quiet },
        probe: probeLocalPort,
      });
      expect(reserved.status).toBe('reserved');
    },
    20_000,
  );
});
