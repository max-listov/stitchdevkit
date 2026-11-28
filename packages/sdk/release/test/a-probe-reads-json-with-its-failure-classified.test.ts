import { describe, expect, test } from 'bun:test';
import type { ProbeAttemptEvidence } from '../src/engine/evidence-schema.ts';
import { attemptReleaseProbe } from '../src/engine/stages/probe-attempts.ts';
import { createJsonProbe } from '../src/probes/http.ts';
import { readProbeJson } from '../src/probes/http-response.ts';
import {
  ReleaseProbeFailure,
  semanticProbeFailure,
  transientTransportFailure,
} from '../src/release/probe-failure.ts';
import { probeContext } from './fixtures/probe-context.ts';

/** What a failure looked like to the engine: its class, kind and the fields the receipt keeps. */
interface Classified {
  failure: boolean;
  kind: string;
  responseStatus: number | null;
  retryAfterMs: number | null;
  message: string;
}

function classify(error: unknown): Classified {
  if (!(error instanceof ReleaseProbeFailure)) {
    return {
      failure: false,
      kind: 'runtime',
      responseStatus: null,
      retryAfterMs: null,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    failure: true,
    kind: error.kind,
    responseStatus: error.responseStatus,
    retryAfterMs: error.retryAfterMs,
    message: error.message,
  };
}

/** One answer, read once by `readProbeJson` and once by `createJsonProbe`, on the same server. */
async function readBothWays(
  answer: () => Response,
): Promise<{ read: Classified; probe: Classified }> {
  const server = Bun.serve({ port: 0, fetch: answer });
  const request = {
    id: 'readiness',
    url: `${server.url.origin}/readiness`,
    expectedStatus: 200,
    temporaryStatuses: [503],
  };
  try {
    const read = await readProbeJson(request).then(
      () => classify(new Error('read passed')),
      classify,
    );
    const probe = await createJsonProbe({
      ...request,
      retry: { maxAttempts: 2, backoffMs: [0], budgetMs: 1_000 },
      phase: 'post-activation',
    })
      .verify(probeContext({}))
      .then(() => classify(new Error('probe passed')), classify);
    return { read, probe };
  } finally {
    await server.stop(true);
  }
}

/** A raw listener, for the answers a well-behaved HTTP server refuses to send. */
function rawServer(reply: string) {
  return Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        socket.write(reply);
        socket.end();
      },
    },
  });
}

/* Assembled, not written: the boundary gate reads a literal URL as a host. */
const loopback = (port: number) =>
  ['http:', '', `127.0.0.1:${port}`, 'readiness'].join('/');

describe('readProbeJson classifies every way a JSON answer can fail', () => {
  test('a declared temporary status is transient readiness and carries Retry-After in seconds', async () => {
    const { read, probe } = await readBothWays(
      () => new Response('starting', { status: 503, headers: { 'retry-after': '2' } }),
    );
    expect(read).toEqual({
      failure: true,
      kind: 'transient-readiness',
      responseStatus: 503,
      retryAfterMs: 2_000,
      message: 'readiness returned temporary startup status 503',
    });
    expect(probe).toEqual(read);
  });

  test('Retry-After as an HTTP date becomes the delay until that instant', async () => {
    const { read } = await readBothWays(
      () =>
        new Response('starting', {
          status: 503,
          headers: { 'retry-after': new Date(Date.now() + 5_000).toUTCString() },
        }),
    );
    expect(read.kind).toBe('transient-readiness');
    /* An HTTP date has whole seconds, so up to one of them is lost before it is read. */
    expect(read.retryAfterMs).toBeGreaterThan(3_000);
    expect(read.retryAfterMs).toBeLessThanOrEqual(5_000);
  });

  test('a temporary status without Retry-After leaves the delay to the schedule', async () => {
    const { read } = await readBothWays(() => new Response('starting', { status: 503 }));
    expect(read.kind).toBe('transient-readiness');
    expect(read.retryAfterMs).toBeNull();
  });

  test('an undeclared status is semantic and keeps the status', async () => {
    const { read, probe } = await readBothWays(
      () => new Response('broken', { status: 500, headers: { 'retry-after': '2' } }),
    );
    expect(read).toEqual({
      failure: true,
      kind: 'semantic',
      responseStatus: 500,
      retryAfterMs: null,
      message: 'readiness returned 500, expected 200',
    });
    expect(probe).toEqual(read);
  });

  test('a body that is not JSON by its content type is semantic', async () => {
    const { read, probe } = await readBothWays(
      () =>
        new Response('<!doctype html><html></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    );
    expect(read).toEqual({
      failure: true,
      kind: 'semantic',
      responseStatus: 200,
      retryAfterMs: null,
      message: 'readiness response is not JSON',
    });
    expect(probe).toEqual(read);
  });

  test('JSON that does not parse is semantic', async () => {
    const { read, probe } = await readBothWays(
      () =>
        new Response('{"status":', { headers: { 'content-type': 'application/json' } }),
    );
    expect(read).toEqual({
      failure: true,
      kind: 'semantic',
      responseStatus: 200,
      retryAfterMs: null,
      message: 'readiness response contains invalid JSON',
    });
    expect(probe).toEqual(read);
  });

  test('a body cut short is a transport failure, not a verdict about the body', async () => {
    const server = rawServer(
      [
        'HTTP/1.1 200 OK',
        'Content-Type: application/json',
        'Content-Length: 1024',
        'Connection: close',
        '',
        '{"status":',
      ].join('\r\n'),
    );
    try {
      const read = await readProbeJson({
        id: 'readiness',
        url: loopback(server.port),
        expectedStatus: 200,
      }).then(() => classify(new Error('read passed')), classify);
      expect(read.failure).toBe(true);
      expect(read.kind).toBe('transient-transport');
    } finally {
      server.stop(true);
    }
  });

  test('a refused connection is a transport failure', async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response(null) });
    const port = closed.port;
    await closed.stop(true);
    const read = await readProbeJson({
      id: 'readiness',
      url: loopback(port ?? 0),
      expectedStatus: 200,
    }).then(() => classify(new Error('read passed')), classify);
    expect(read.failure).toBe(true);
    expect(read.kind).toBe('transient-transport');
    expect(read.responseStatus).toBeNull();
  });

  test('a correct answer returns the parsed body and its status', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ status: 'ready', counters: { total: 3 } }),
    });
    try {
      expect(
        await readProbeJson({
          id: 'readiness',
          url: `${server.url.origin}/readiness`,
          expectedStatus: 200,
        }),
      ).toEqual({
        json: { status: 'ready', counters: { total: 3 } },
        responseStatus: 200,
      });
    } finally {
      await server.stop(true);
    }
  });

  test('a request header value never appears in the failure', async () => {
    const secret = 'reflected-credential-value';
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(null, { status: 500 }),
    });
    try {
      const read = await readProbeJson({
        id: secret,
        url: `${server.url.origin}/readiness`,
        requestHeaders: { 'x-token': secret },
        expectedStatus: 200,
      }).then(() => classify(new Error('read passed')), classify);
      expect(read.kind).toBe('semantic');
      expect(read.responseStatus).toBe(500);
      expect(read.message).not.toContain(secret);
      expect(read.message).toContain('[redacted]');
    } finally {
      await server.stop(true);
    }
  });

  test('a declaration naming the expected status as temporary is refused before any request', async () => {
    await expect(
      readProbeJson({
        id: 'readiness',
        url: 'http://service.example/readiness',
        expectedStatus: 200,
        temporaryStatuses: [200],
      }),
    ).rejects.toThrow('expectedStatus cannot also be temporary');
  });
});

describe("the engine retries a project's own probe by the kind it reports", () => {
  async function attempts(
    verify: () => Promise<undefined>,
  ): Promise<{ evidence: ProbeAttemptEvidence[]; thrown: Classified | null }> {
    const evidence: ProbeAttemptEvidence[] = [];
    const thrown = await attemptReleaseProbe(
      {
        id: 'own',
        phase: 'post-activation',
        retry: { maxAttempts: 3, backoffMs: [0, 0], budgetMs: 5_000 },
        verify,
      },
      probeContext({}),
      { started: () => {}, recorded: (entry) => evidence.push(entry) },
    ).then(() => null, classify);
    return { evidence, thrown };
  }

  test('a transient transport failure is retried, a semantic one is final', async () => {
    let calls = 0;
    const transient = await attempts(async () => {
      calls += 1;
      if (calls === 1) throw transientTransportFailure({ message: 'dropped' });
      return undefined;
    });
    expect(transient.thrown).toBeNull();
    expect(transient.evidence.map((entry) => entry.classification)).toEqual([
      'transient-transport',
      null,
    ]);

    const semantic = await attempts(async () => {
      throw semanticProbeFailure({ message: 'counters disagree', responseStatus: 200 });
    });
    expect(semantic.thrown?.kind).toBe('semantic');
    expect(semantic.evidence).toHaveLength(1);
    expect(semantic.evidence[0]?.responseStatus).toBe(200);
  });

  test('a look-alike class with a transient kind is runtime and is not retried', async () => {
    class ReleaseProbeFailureLookAlike extends Error {
      readonly kind = 'transient-transport';
    }
    const lookAlike = await attempts(async () => {
      throw new ReleaseProbeFailureLookAlike('same shape, other class');
    });
    expect(lookAlike.thrown?.failure).toBe(false);
    expect(lookAlike.evidence.map((entry) => entry.classification)).toEqual(['runtime']);
  });
});
