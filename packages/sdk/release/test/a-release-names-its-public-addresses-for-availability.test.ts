import { expect, test } from 'bun:test';
import { z } from 'zod';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';

/*
 * Five products wrote the same sampler around `fetch`. A project names its public addresses and
 * the windows; the reason of an unready sample names the target and what it answered.
 */
test('every named address answering as expected is ready; any other answer is named', async () => {
  let health: unknown = { status: 'ok' };
  let page = 200;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/health') return Response.json(health);
      if (url.pathname === '/page') return new Response('page', { status: page });
      return new Response('moved', { status: 302, headers: { location: '/page' } });
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const measurement = httpAvailabilityMeasurement({
      probeId: 'public-path',
      targets: [
        { id: 'api', url: `${base}/health`, body: z.object({ status: z.literal('ok') }) },
        { id: 'page', url: `${base}/page` },
      ],
      sampleIntervalMs: 1_000,
      preWindowMs: 1_500,
      postWindowMs: 3_000,
      timeoutMs: 300_000,
    });
    expect(measurement.probeId).toBe('public-path');
    expect(await measurement.sample()).toBe('ready');
    health = { status: 'starting' };
    page = 503;
    expect(await measurement.sample()).toEqual({
      status: 'unready',
      reason: 'api: unexpected response body; page: HTTP 503',
    });
    /* A redirect is an answer of its own: the sampler does not follow it to a page that is up. */
    const redirected = httpAvailabilityMeasurement({
      probeId: 'public-path',
      targets: [{ id: 'root', url: `${base}/` }],
      sampleIntervalMs: 1_000,
      preWindowMs: 0,
      postWindowMs: 0,
      timeoutMs: 1_000,
    });
    expect(await redirected.sample()).toEqual({
      status: 'unready',
      reason: 'root: HTTP 302',
    });
  } finally {
    server.stop(true);
  }
  expect(() =>
    httpAvailabilityMeasurement({
      probeId: 'nothing',
      targets: [],
      sampleIntervalMs: 1_000,
      preWindowMs: 0,
      postWindowMs: 0,
      timeoutMs: 1_000,
    }),
  ).toThrow('http-availability-without-targets');
});
