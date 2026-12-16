import { expect, test } from 'bun:test';
import { z } from 'zod';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';

/*
 * A process that goes away badly resets the kept-alive connections its clients hold. Bun's `fetch`
 * sends an idempotent request again on a new connection when a pooled one is reset, so a sampler
 * built on it saw a ready answer from the next process and never the reset that a browser or a
 * proxy's upstream pool met. The measurement keeps its connections alive as those clients do and
 * counts each attempt: a reset is an unready sample.
 */

const BODY = '{"status":"ok"}';
const ANSWER = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${BODY.length}\r\nConnection: keep-alive\r\n\r\n${BODY}`;

/** A target speaking HTTP/1.1 by hand, so what it does to a connection is exactly what the test says. */
function target(resetOnRequest: number | null) {
  let connections = 0;
  const server = Bun.listen<{ requests: number }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        connections += 1;
        socket.data = { requests: 0 };
      },
      data(socket) {
        socket.data.requests += 1;
        if (socket.data.requests === resetOnRequest) socket.terminate();
        else socket.write(ANSWER);
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/health`,
    connections: () => connections,
    stop: () => server.stop(true),
  };
}

function measure(url: string) {
  return httpAvailabilityMeasurement({
    probeId: 'public-path',
    targets: [
      { id: 'api', url, body: z.object({ status: z.literal('ok') }) },
      { id: 'page', url },
    ],
    sampleIntervalMs: 1_000,
    preWindowMs: 0,
    postWindowMs: 0,
    timeoutMs: 5_000,
    requestTimeoutMs: 5_000,
  });
}

test('a kept-alive connection reset under a sample is an unready sample, not a silent retry', async () => {
  /* Every connection answers its first request and is reset on its second. */
  const resetting = target(2);
  try {
    const measurement = measure(resetting.url);
    expect(await measurement.sample()).toBe('ready');
    const reset = await measurement.sample();
    if (typeof reset === 'string')
      throw new Error(`a reset connection was read as a ${reset} sample`);
    expect(reset.reason).toContain('api: ');
    expect(reset.reason).toContain('(ECONNRESET)');
    expect(reset.reason).toContain('page: ');
    /* The reset connections are gone; the next sample opens new ones and is answered. */
    expect(await measurement.sample()).toBe('ready');
  } finally {
    resetting.stop();
  }
});

test('a target that keeps its connections is ready on the same connections, sample after sample', async () => {
  const steady = target(null);
  try {
    const measurement = measure(steady.url);
    for (let sample = 0; sample < 4; sample += 1)
      expect(await measurement.sample()).toBe('ready');
    /* One connection per target sampled in parallel, reused: the bodies were read to the end. */
    expect(steady.connections()).toBe(2);
  } finally {
    steady.stop();
  }
});

test('a target that does not answer within the answer bound is named by the bound', async () => {
  const silent = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  });
  try {
    const measurement = httpAvailabilityMeasurement({
      probeId: 'public-path',
      targets: [{ id: 'api', url: `http://127.0.0.1:${silent.port}/health` }],
      sampleIntervalMs: 1_000,
      preWindowMs: 0,
      postWindowMs: 0,
      timeoutMs: 5_000,
      requestTimeoutMs: 200,
      answerBoundMs: 400,
    });
    /* The observer waits longer than the request does, so the bound decides, not the observer. */
    expect(measurement.sampleTimeoutMs).toBeGreaterThan(400);
    expect(await measurement.sample()).toEqual({
      status: 'unready',
      reason: 'api: no answer within 400ms (TimeoutError)',
    });
  } finally {
    silent.stop(true);
  }
});

test('a target that routes by name is sampled with its headers, Host included, on the same pool', async () => {
  const seen: { host: string | null; probe: string | null }[] = [];
  const backend = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const host = request.headers.get('host');
      seen.push({ host, probe: request.headers.get('x-probe') });
      return new Response(host === 'app.example.invalid' ? 'ok' : 'unknown site', {
        status: host === 'app.example.invalid' ? 200 : 421,
      });
    },
  });
  try {
    const url = `http://127.0.0.1:${backend.port}/health`;
    const measurement = (headers?: Record<string, string>) =>
      httpAvailabilityMeasurement({
        probeId: 'public-path',
        targets: [{ id: 'site', url, ...(headers ? { headers } : {}) }],
        sampleIntervalMs: 1_000,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      });
    const named = measurement({ Host: 'app.example.invalid', 'x-probe': 'availability' });
    expect(await named.sample()).toBe('ready');
    expect(await named.sample()).toBe('ready');
    expect(seen.slice(0, 2)).toEqual([
      { host: 'app.example.invalid', probe: 'availability' },
      { host: 'app.example.invalid', probe: 'availability' },
    ]);
    /* Without the name the backend answers as it answers a stranger. */
    expect(await measurement().sample()).toEqual({
      status: 'unready',
      reason: 'site: HTTP 421',
    });
  } finally {
    backend.stop(true);
  }
});

test('a measurement takes no request of its own: one that retried a reset would count two attempts as one', () => {
  const measurement = httpAvailabilityMeasurement({
    probeId: 'public-path',
    targets: [{ id: 'site', url: 'http://127.0.0.1:9/health' }],
    sampleIntervalMs: 1_000,
    preWindowMs: 0,
    postWindowMs: 0,
    timeoutMs: 5_000,
    // @ts-expect-error the caller's request was removed; a target's `headers` say what it needs.
    request: fetch,
  });
  expect(measurement.probeId).toBe('public-path');
});
