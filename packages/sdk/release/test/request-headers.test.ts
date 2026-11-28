import { expect, test } from 'bun:test';
import { createHttpProbe, createJsonProbe } from '../src/probes/http.ts';
import { createMcpToolProbe } from '../src/probes/mcp.ts';
import { redactRequestFailure } from '../src/probes/request-headers.ts';
import { createSocketIoProbe } from '../src/probes/socket-io.ts';
import { ReleaseProbeFailure } from '../src/release/probe-failure.ts';
import { probeContext } from './fixtures/probe-context.ts';

const context = probeContext({});

test('HTTP/JSON send explicit headers, preserve omission and enforce status/body/release', async () => {
  const requests: { proto: string | null; host: string | null; custom: string | null }[] =
    [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const proto = request.headers.get('x-forwarded-proto');
      requests.push({
        proto,
        host: request.headers.get('host'),
        custom: request.headers.get('x-probe'),
      });
      return Response.json(
        { status: 'healthy', release: context.sha.slice(0, 12) },
        { status: proto === 'http' ? 200 : 400 },
      );
    },
  });
  const config = {
    id: 'http',
    url: server.url.href,
    expectedStatus: 200,
    phase: 'post-activation',
  } satisfies Parameters<typeof createHttpProbe>[0];
  const requestHeaders = {
    'X-Forwarded-Proto': 'http',
    Host: 'service.example',
    'X-Probe': 'explicit',
  };
  try {
    await expect(createHttpProbe(config).verify(context)).rejects.toThrow('returned 400');
    await expect(createJsonProbe(config).verify(context)).rejects.toThrow('returned 400');
    const http = createHttpProbe({
      ...config,
      requestHeaders,
      bodyIncludes: ['healthy'],
      expectedHeaders: { 'content-type': 'application/json' },
    });
    await http.verify(context);
    const json = createJsonProbe({
      ...config,
      requestHeaders,
      releasePath: 'release',
      equals: { status: 'healthy' },
    });
    await json.verify(context);
    expect(requests.slice(0, 2).map((request) => request.proto)).toEqual([null, null]);
    expect(requests.slice(2)).toEqual(
      Array(2).fill({ proto: 'http', host: 'service.example', custom: 'explicit' }),
    );
    await expect(
      createHttpProbe({ ...config, requestHeaders, bodyIncludes: ['wrong-body'] }).verify(
        context,
      ),
    ).rejects.toThrow('body does not contain');
    await expect(
      createHttpProbe({ ...config, requestHeaders, expectedStatus: 201 }).verify(context),
    ).rejects.toThrow('returned 200, expected 201');
    await expect(json.verify({ ...context, sha: 'b'.repeat(40) })).rejects.toThrow(
      'release mismatch',
    );
    await expect(
      createJsonProbe({ ...config, requestHeaders, equals: { status: 'wrong' } }).verify(
        context,
      ),
    ).rejects.toThrow('status mismatch');
    // A process-bound probe compares against the retained process, not the new global SHA.
    await createJsonProbe({
      ...config,
      requestHeaders,
      process: 'api',
      releasePath: 'release',
    }).verify({
      ...context,
      sha: 'b'.repeat(40),
      processBindings: {
        api: { sha: context.sha, releaseRoot: '/srv/fixture', outputs: {} },
      },
    });
  } finally {
    server.stop(true);
  }
});

test('all four constructors reject malformed names, values and ambiguous duplicate names without exposing values', () => {
  const constructors = [
    (requestHeaders: Record<string, string>) =>
      createHttpProbe({
        id: 'http',
        url: 'http://127.0.0.1/',
        expectedStatus: 200,
        phase: 'public',
        requestHeaders,
      }),
    (requestHeaders: Record<string, string>) =>
      createJsonProbe({
        id: 'json',
        url: 'http://127.0.0.1/',
        expectedStatus: 200,
        phase: 'public',
        requestHeaders,
      }),
    (requestHeaders: Record<string, string>) =>
      createSocketIoProbe({
        id: 'socket',
        url: 'ws://127.0.0.1/',
        phase: 'public',
        requestHeaders,
      }),
    (requestHeaders: Record<string, string>) =>
      createMcpToolProbe({
        id: 'mcp',
        url: 'http://127.0.0.1/mcp',
        phase: 'public',
        tokenEnv: 'TOKEN',
        tool: 'read',
        arguments: {},
        requirement: 'required',
        requestHeaders,
      }),
  ];
  for (const create of constructors) {
    const malformed: Record<string, string>[] = [
      { 'bad name': 'secret-value' },
      { '': 'secret-value' },
      { 'x-token': 'secret-value\r\ninjected: true' },
      { 'x-token': 'secret-value\0' },
      { 'x-token': 'secret-value\u2603' },
      { 'X-Token': 'secret-value', 'x-token': 'other-secret-value' },
    ];
    for (const requestHeaders of malformed) {
      try {
        create(requestHeaders);
        throw new Error('invalid headers accepted');
      } catch (error) {
        expect(String(error)).toMatch(/Invalid HTTP header|Duplicate HTTP header/);
        expect(String(error)).not.toContain('secret-value');
      }
    }
    expect(() => create({ 'x-empty': '', 'x-valid': 'value\tvalue' })).not.toThrow();
  }
});

test('response echoes do not expose request headers, including retry failure cause and metadata', async () => {
  const secret = 'private-header-value';
  const server = Bun.serve({
    port: 0,
    fetch: (request) => new Response(request.headers.get('x-token')),
  });
  try {
    const probe = createHttpProbe({
      id: 'echo',
      url: server.url.href,
      expectedStatus: 200,
      bodyIncludes: ['missing'],
      requestHeaders: { 'X-Token': secret },
      phase: 'public',
    });
    const error = await probe.verify(context).then(
      () => null,
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('[redacted]');
    expect(Bun.inspect(error)).not.toContain(secret);
    const transient = redactRequestFailure(
      new ReleaseProbeFailure('transient-readiness', secret, {
        responseStatus: 503,
        retryAfterMs: 12,
        cause: new Error(secret),
      }),
      [secret],
    );
    expect(transient).toMatchObject({
      kind: 'transient-readiness',
      responseStatus: 503,
      retryAfterMs: 12,
    });
    expect(Bun.inspect(transient)).not.toContain(secret);
    expect(redactRequestFailure('ordinary failure', [])).toMatchObject({
      message: 'ordinary failure',
    });
  } finally {
    server.stop(true);
  }
});

test('JSON temporary status and permanent status retain their distinct classifications with headers', async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response(null, { status: 503, headers: { 'retry-after': '1' } }),
  });
  const config = {
    id: 'readiness',
    url: server.url.href,
    expectedStatus: 200,
    phase: 'post-activation',
    requestHeaders: { 'x-forwarded-proto': 'http' },
  } satisfies Parameters<typeof createJsonProbe>[0];
  try {
    const failure = await createJsonProbe({
      ...config,
      temporaryStatuses: [503],
      retry: { maxAttempts: 2, backoffMs: [1], budgetMs: 2_000 },
    })
      .verify(context)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      kind: 'transient-readiness',
      responseStatus: 503,
      retryAfterMs: 1000,
    });
    const semantic = await createJsonProbe(config)
      .verify(context)
      .catch((error: unknown) => error);
    expect(semantic).toMatchObject({ kind: 'semantic', responseStatus: 503 });
  } finally {
    server.stop(true);
  }
});
