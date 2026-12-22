import { describe, expect, test } from 'bun:test';
import {
  type HttpReadinessProbeContext,
  managedApplicationHttpReadinessProbe,
} from '../src/managed-application/managed-application-readiness.ts';

function fakeContext(input: { port?: string }): HttpReadinessProbeContext {
  return {
    sha: 'a'.repeat(40),
    releaseRoot: 'releases/aaa',
    stateRoot: 'state',
    processBindings:
      input.port === undefined
        ? {}
        : {
            'sample-api': {
              releaseEnvironment: { PORT: input.port },
            },
          },
  };
}

describe('managedApplicationHttpReadinessProbe', () => {
  test('retries ECONNREFUSED on a real loopback socket until the server binds and answers 200', async () => {
    /* Pick a free loopback port, close it so initial probes hit real ECONNREFUSED, then re-bind after 3 failed attempts. */
    const probeServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('ok'),
    });
    const port = probeServer.port;
    probeServer.stop(true);
    expect(port).toBeDefined();

    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    let attempts = 0;
    const probe = managedApplicationHttpReadinessProbe({
      probe: {
        kind: 'http',
        path: '/health',
        timeoutMs: 10_000,
        json: { ok: true },
      },
      role: {
        processName: 'sample-api',
        portEnvironmentName: 'PORT',
      },
      pollIntervalMs: 10,
      fetchImpl: async (url, init) => {
        attempts += 1;
        if (attempts === 4 && servers.length === 0) {
          servers.push(
            Bun.serve({
              hostname: '127.0.0.1',
              port,
              fetch: () => Response.json({ ok: true }),
            }),
          );
        }
        return fetch(url, init);
      },
    });
    try {
      const detail = await probe.verify(fakeContext({ port: String(port) }));
      expect(detail).toBeUndefined();
      expect(attempts).toBeGreaterThanOrEqual(4);
    } finally {
      for (const started of servers) started.stop(true);
    }
  });

  test('retries transient ECONNREFUSED, connection resets, and 5xx until ready within timeoutMs', async () => {
    let clock = 1_000;
    const responses: Array<() => Promise<Response>> = [
      () =>
        Promise.reject(
          new Error(
            'Unable to connect. Is the computer able to access the url? (ECONNREFUSED)',
          ),
        ),
      () => Promise.reject(new Error('ECONNRESET')),
      () => Promise.resolve(new Response('starting', { status: 503 })),
      () => Promise.resolve(new Response('bad gateway', { status: 502 })),
      () => Promise.resolve(Response.json({ status: 'ok' }, { status: 200 })),
    ];
    let index = 0;
    const probe = managedApplicationHttpReadinessProbe({
      probe: {
        kind: 'http',
        path: '/health',
        timeoutMs: 30_000,
        json: { status: 'ok' },
      },
      role: { processName: 'sample-api', portEnvironmentName: 'PORT' },
      pollIntervalMs: 500,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetchImpl: async () => {
        const next = responses[index] ?? responses.at(-1);
        index += 1;
        return next ? next() : new Response('unexpected', { status: 500 });
      },
    });

    const detail = await probe.verify(fakeContext({ port: '3999' }));
    expect(detail).toBeUndefined();
    expect(index).toBe(5);
    expect(clock - 1_000).toBe(2_000);
  });

  test('fails with exact elapsed duration and cause when the port never opens within timeoutMs', async () => {
    let clock = 5_000;
    let attempts = 0;
    const probe = managedApplicationHttpReadinessProbe({
      probe: {
        kind: 'http',
        url: 'http://127.0.0.1:3998/health',
        timeoutMs: 3_000,
      },
      role: { processName: 'sample-api', portEnvironmentName: null },
      pollIntervalMs: 500,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetchImpl: async () => {
        attempts += 1;
        throw new Error('ECONNREFUSED');
      },
    });

    await expect(probe.verify(fakeContext({}))).rejects.toThrow(
      'managed application readiness: http://127.0.0.1:3998/health did not answer after 3000ms (timeout 3000ms): ECONNREFUSED',
    );
    expect(attempts).toBe(7);
  });

  test('fails fast with exact elapsed time when the supervised role process exits during startup', async () => {
    let clock = 10_000;
    let inspectCalls = 0;
    const probe = managedApplicationHttpReadinessProbe({
      probe: {
        kind: 'http',
        url: 'http://127.0.0.1:3997/health',
        timeoutMs: 30_000,
      },
      role: { processName: 'sample-api', portEnvironmentName: null },
      pollIntervalMs: 250,
      livenessIntervalMs: 500,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      inspectProcessStatus: async () => {
        inspectCalls += 1;
        return inspectCalls >= 2 ? 'errored' : null;
      },
    });

    await expect(probe.verify(fakeContext({}))).rejects.toThrow(
      'managed application readiness: process sample-api is not running (errored) after 1000ms while waiting for http://127.0.0.1:3997/health (last failure: ECONNREFUSED)',
    );
    expect(clock - 10_000).toBe(1_000);
  });

  test('fails immediately without waiting full timeout on 4xx responses or expectedJson mismatch', async () => {
    let clock = 20_000;
    let attempts = 0;
    const probe404 = managedApplicationHttpReadinessProbe({
      probe: {
        kind: 'http',
        url: 'http://127.0.0.1:3996/health',
        timeoutMs: 30_000,
      },
      role: { processName: 'sample-api', portEnvironmentName: null },
      pollIntervalMs: 500,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetchImpl: async () => {
        attempts += 1;
        return new Response('not found', { status: 404 });
      },
    });
    await expect(probe404.verify(fakeContext({}))).rejects.toThrow(
      'managed application readiness: http://127.0.0.1:3996/health answered 404 after 0ms',
    );
    expect(attempts).toBe(1);

    const probeBadJson = managedApplicationHttpReadinessProbe({
      probe: {
        kind: 'http',
        path: '/health',
        timeoutMs: 30_000,
        json: { ok: true },
      },
      role: { processName: 'sample-api', portEnvironmentName: 'PORT' },
      nowMs: () => clock,
      fetchImpl: async () => Response.json({ ok: false }),
    });
    await expect(probeBadJson.verify(fakeContext({ port: '3996' }))).rejects.toThrow(
      'managed application readiness: http://127.0.0.1:3996/health expected ok=true, got false after 0ms',
    );
  });
});
