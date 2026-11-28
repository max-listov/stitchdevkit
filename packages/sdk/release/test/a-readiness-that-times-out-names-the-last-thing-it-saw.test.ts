import { expect, test } from 'bun:test';
import { waitForHttp } from '../src/runtime/driver/linux-process-support.ts';

const base = {
  path: '/health',
  statuses: [200],
  timeoutMs: 400,
  alive: async () => true,
  signal: new AbortController().signal,
};

/*
 * A readiness wait that ends without success reports why, in the one thing it can know: the
 * last observation. An endpoint that never answered, one that answered with the wrong status
 * and one that answered with the wrong body read differently to the person debugging a start.
 */
test('a server that answers as declared is ready', async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response('ok') });
  try {
    expect(await waitForHttp({ ...base, port: server.port ?? 0 })).toEqual({
      ready: true,
    });
  } finally {
    await server.stop(true);
  }
});

test('a server that answers with the wrong status or the wrong body is named, not just not ready', async () => {
  const unavailable = Bun.serve({
    port: 0,
    fetch: () => new Response('no', { status: 503 }),
  });
  try {
    expect(await waitForHttp({ ...base, port: unavailable.port ?? 0 })).toEqual({
      ready: false,
      last: 'status 503',
    });
  } finally {
    await unavailable.stop(true);
  }
  const wrongBody = Bun.serve({ port: 0, fetch: () => new Response('starting') });
  try {
    expect(
      await waitForHttp({ ...base, port: wrongBody.port ?? 0, bodyIncludes: 'ready' }),
    ).toEqual({
      ready: false,
      last: 'status 200 with a body that lacks the declared text',
    });
  } finally {
    await wrongBody.stop(true);
  }
});

test('nothing listening names the failed request, and a dead process ends the wait at once', async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = closed.port ?? 0;
  await closed.stop(true);
  const refused = await waitForHttp({ ...base, port });
  expect(refused.ready).toBe(false);
  if (!refused.ready) expect(refused.last).toStartWith('the request failed (');

  expect(await waitForHttp({ ...base, port, alive: async () => false })).toEqual({
    ready: false,
    last: 'the process exited',
  });
});
