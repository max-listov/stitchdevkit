import { expect, test } from 'bun:test';
import path from 'node:path';
import { runFiniteCommand } from '../../src/command.ts';
import { createJsonProbe } from '../src/probes/http.ts';
import { createSocketIoProbe } from '../src/probes/socket-io.ts';
import { probeContext } from './fixtures/probe-context.ts';

test('header-bearing HTTP and Engine.IO requests retain their native ten-second deadlines', async () => {
  const http = Bun.serve({
    port: 0,
    fetch: () => new Promise<Response>(() => undefined),
  });
  const socket = Bun.serve({
    port: 0,
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
    },
    websocket: { message() {} },
  });
  try {
    const headers = { 'X-Forwarded-Proto': 'http' };
    const started = performance.now();
    const failures = await Promise.all([
      createJsonProbe({
        id: 'http',
        url: http.url.href,
        expectedStatus: 200,
        phase: 'public',
        requestHeaders: headers,
      })
        .verify(probeContext({}))
        .catch((error: unknown) => error),
      createSocketIoProbe({
        id: 'socket',
        url: `ws://127.0.0.1:${socket.port}/`,
        phase: 'public',
        requestHeaders: headers,
      })
        .verify(probeContext({}))
        .catch((error: unknown) => error),
    ]);
    expect(failures[0]).toMatchObject({
      kind: 'transient-transport',
      message: expect.stringContaining('HTTP request failed'),
    });
    expect(failures[1]).toMatchObject({
      kind: 'transient-transport',
      message: 'Socket.IO Engine.IO handshake timed out',
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(9_000);
  } finally {
    http.stop(true);
    socket.stop(true);
  }
}, 15_000);

test('cancelling the native verifier command interrupts an in-flight header-bearing request', async () => {
  const controller = new AbortController();
  let received = false;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      received = request.headers.get('x-forwarded-proto') === 'http';
      controller.abort();
      return new Promise<Response>(() => undefined);
    },
  });
  try {
    const code = `
      import { createJsonProbe } from './packages/sdk/release/src/probes/http.ts';
      import { probeContext } from './packages/sdk/release/test/fixtures/probe-context.ts';
      await createJsonProbe({ id: 'cancel', url: ${JSON.stringify(server.url.href)}, expectedStatus: 200,
        phase: 'public', requestHeaders: { 'X-Forwarded-Proto': 'http' } }).verify(probeContext({}));
    `;
    await expect(
      runFiniteCommand({
        argv: [process.execPath, '-e', code],
        cwd: path.resolve(import.meta.dir, '../../../..'),
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 4096 } },
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(received).toBe(true);
  } finally {
    server.stop(true);
  }
}, 10_000);
