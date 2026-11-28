import { expect, test } from 'bun:test';
import type { ServerWebSocket } from 'bun';
import { createSocketIoProbe } from '../src/probes/socket-io.ts';
import { ReleaseProbeFailure } from '../src/release/probe-failure.ts';
import { probeContext } from './fixtures/probe-context.ts';

/** What a real Engine.IO v4 server sends first on the WebSocket transport. */
const OPEN_PACKET = `0${JSON.stringify({
  sid: 'fixture-session',
  upgrades: [],
  pingInterval: 25_000,
  pingTimeout: 20_000,
  maxPayload: 1_000_000,
})}`;

/**
 * An endpoint speaking only as much Engine.IO as the probe asks about: like the real server, it
 * refuses an upgrade that does not name its protocol and transport, and otherwise lets the
 * caller decide what the first frame is. No Socket.IO library is involved.
 */
function endpoint(onOpen: (socket: ServerWebSocket<undefined>) => void) {
  return Bun.serve({
    port: 0,
    fetch(request, server) {
      const query = new URL(request.url).searchParams;
      if (query.get('EIO') !== '4' || query.get('transport') !== 'websocket')
        return Response.json({ code: 0, message: 'Transport unknown' }, { status: 400 });
      return server.upgrade(request)
        ? undefined
        : new Response('upgrade required', { status: 426 });
    },
    websocket: { open: onOpen, message() {} },
  });
}

const handshakeUrl = (port: number | undefined) =>
  `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`;

function probeOf(url: string, requestHeaders?: Record<string, string>) {
  return createSocketIoProbe({
    id: 'socket',
    url,
    requestHeaders,
    phase: 'post-activation',
  });
}

async function failureOf(url: string): Promise<ReleaseProbeFailure> {
  const outcome = await probeOf(url)
    .verify(probeContext({}))
    .then(
      () => null,
      (error: unknown) => error,
    );
  if (!(outcome instanceof ReleaseProbeFailure))
    throw new Error(`the probe was expected to fail, got ${String(outcome)}`);
  return outcome;
}

test('a server that sends the Engine.IO OPEN packet passes the handshake', async () => {
  const server = endpoint((socket) => socket.send(OPEN_PACKET));
  try {
    await expect(
      probeOf(handshakeUrl(server.port)).verify(probeContext({})),
    ).resolves.toBeUndefined();
  } finally {
    server.stop(true);
  }
});

test('native Engine.IO handshake honors Host/Origin/proto and leaves strict ingress refusals intact', async () => {
  const attempts: { host: string | null; origin: string | null; proto: string | null }[] =
    [];
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      const headers = {
        host: request.headers.get('host'),
        origin: request.headers.get('origin'),
        proto: request.headers.get('x-forwarded-proto'),
      };
      attempts.push(headers);
      if (
        headers.host !== 'service.example' ||
        headers.origin !== 'http://service.example' ||
        headers.proto !== 'http'
      )
        return new Response('Invalid proxy origin', { status: 400 });
      return server.upgrade(request)
        ? undefined
        : new Response('upgrade required', { status: 426 });
    },
    websocket: {
      open(socket) {
        socket.send(OPEN_PACKET);
      },
      message() {},
    },
  });
  const headers = {
    Host: 'service.example',
    Origin: 'http://service.example',
    'X-Forwarded-Proto': 'http',
  };
  try {
    await expect(
      probeOf(handshakeUrl(server.port), headers).verify(probeContext({})),
    ).resolves.toBeUndefined();
    for (const requestHeaders of [
      undefined,
      { ...headers, Origin: 'http://other.example' },
      { ...headers, 'X-Forwarded-Proto': 'https' },
      { Host: headers.Host, Origin: headers.Origin },
    ]) {
      await expect(
        probeOf(handshakeUrl(server.port), requestHeaders).verify(probeContext({})),
      ).rejects.toThrow('handshake failed');
    }
    expect(attempts).toEqual([
      { host: 'service.example', origin: 'http://service.example', proto: 'http' },
      { host: `127.0.0.1:${server.port}`, origin: null, proto: null },
      { host: 'service.example', origin: 'http://other.example', proto: 'http' },
      { host: 'service.example', origin: 'http://service.example', proto: 'https' },
      { host: 'service.example', origin: 'http://service.example', proto: null },
    ]);
  } finally {
    server.stop(true);
  }
});

test('a WebSocket server that speaks something else is refused at once, and is not retried', async () => {
  for (const first of ['hello', new Uint8Array([4, 1, 2]), '40']) {
    const server = endpoint((socket) => socket.send(first));
    try {
      const failure = await failureOf(handshakeUrl(server.port));
      expect([first, failure.kind, failure.message]).toEqual([
        first,
        'semantic',
        'Socket.IO endpoint answered with something other than the Engine.IO OPEN packet',
      ]);
    } finally {
      server.stop(true);
    }
  }
});

test('a server that closes before OPEN fails the handshake as a transport failure', async () => {
  const server = endpoint((socket) => socket.close());
  try {
    const failure = await failureOf(handshakeUrl(server.port));
    expect([failure.kind, failure.message]).toEqual([
      'transient-transport',
      'Socket.IO endpoint closed the connection before the Engine.IO OPEN packet',
    ]);
  } finally {
    server.stop(true);
  }
});

test('an endpoint that refuses the upgrade, or that nobody listens on, fails the handshake', async () => {
  const server = endpoint((socket) => socket.send(OPEN_PACKET));
  const { port } = server;
  try {
    // The server only answers an Engine.IO URL; the same server, asked for another path, is the wrong endpoint.
    const wrong = await failureOf(`ws://127.0.0.1:${port}/socket.io/`);
    expect([wrong.kind, wrong.message]).toEqual([
      'transient-transport',
      'Socket.IO Engine.IO handshake failed',
    ]);
  } finally {
    server.stop(true);
  }
  const unavailable = await failureOf(handshakeUrl(port));
  expect([unavailable.kind, unavailable.message]).toEqual([
    'transient-transport',
    'Socket.IO Engine.IO handshake failed',
  ]);
});
