import { expect, test } from 'bun:test';
import { z } from 'zod';
import { callMcpTool } from '../src/adapters/mcp/client.ts';
import { createMcpToolProbe } from '../src/probes/mcp.ts';
import { probeContext } from './fixtures/probe-context.ts';

interface Exchange {
  method: string;
  authorization: string | null;
  session: string | null;
  proto: string | null;
  params: Record<string, unknown> | undefined;
}

const JsonRpcRequestSchema = z.object({
  id: z.number().optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/**
 * A stateless Streamable HTTP endpoint that speaks as much MCP as a verifier needs: it records
 * every JSON-RPC request with the headers that carried it, and answers the tool call as told.
 * No MCP server library is involved.
 */
function mcpEndpoint(
  toolCall: (id: number | undefined) => Response | Promise<Response>,
  requireProto = false,
) {
  const exchanges: Exchange[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (requireProto && request.headers.get('x-forwarded-proto') !== 'http')
        return new Response('Invalid proxy origin', { status: 400 });
      if (request.method === 'DELETE') return new Response(null, { status: 200 });
      if (request.method !== 'POST') return new Response('no stream', { status: 405 });
      const body = JsonRpcRequestSchema.parse(await request.json());
      exchanges.push({
        method: body.method,
        authorization: request.headers.get('authorization'),
        session: request.headers.get('mcp-session-id'),
        proto: request.headers.get('x-forwarded-proto'),
        params: body.params,
      });
      const result = (value: unknown, headers: Record<string, string> = {}) =>
        Response.json({ jsonrpc: '2.0', id: body.id, result: value }, { headers });
      if (body.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      if (body.method === 'initialize')
        return result(
          {
            protocolVersion: body.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1.0.0' },
          },
          { 'mcp-session-id': 'fixture-session' },
        );
      if (body.method === 'tools/call') return toolCall(body.id);
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32601, message: 'unknown method' },
      });
    },
  });
  return { server, exchanges, url: `http://127.0.0.1:${server.port}/mcp` };
}

const toolResult = (isError: boolean) => (id: number | undefined) =>
  Response.json({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: 'ok' }], isError },
  });

function probeOf(url: string, requestHeaders?: Record<string, string>) {
  return createMcpToolProbe({
    id: 'mcp',
    url,
    requestHeaders,
    tokenEnv: 'MCP_TOKEN',
    tool: 'example_tool',
    arguments: { last: 1 },
    phase: 'post-activation',
    requirement: 'required',
  });
}

test('the probe handshakes, then calls the declared tool with its arguments, authenticated by the token', async () => {
  const { server, exchanges, url } = mcpEndpoint(toolResult(false));
  try {
    await probeOf(url).verify(probeContext({ MCP_TOKEN: 'fixture-token' }));
    expect(exchanges.map((exchange) => exchange.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
    expect(new Set(exchanges.map((exchange) => exchange.authorization))).toEqual(
      new Set(['Bearer fixture-token']),
    );
    expect(exchanges.map((exchange) => exchange.session)).toEqual([
      null,
      'fixture-session',
      'fixture-session',
    ]);
    expect(exchanges[0]?.params?.clientInfo).toMatchObject({
      name: 'example-service-release-verifier',
    });
    expect(exchanges[2]?.params).toEqual({
      name: 'example_tool',
      arguments: { last: 1 },
    });
  } finally {
    server.stop(true);
  }
});

test('explicit headers cross initialize and tool requests through the ordinary transport', async () => {
  const { server, exchanges, url } = mcpEndpoint(toolResult(false), true);
  try {
    await expect(
      probeOf(url).verify(probeContext({ MCP_TOKEN: 'fixture-token' })),
    ).rejects.toThrow('Invalid proxy origin');
    expect(exchanges).toEqual([]);
    await probeOf(url, { 'X-Forwarded-Proto': 'http' }).verify(
      probeContext({ MCP_TOKEN: 'fixture-token' }),
    );
    expect(
      exchanges.map((exchange) => [
        exchange.method,
        exchange.proto,
        exchange.authorization,
      ]),
    ).toEqual([
      ['initialize', 'http', 'Bearer fixture-token'],
      ['notifications/initialized', 'http', 'Bearer fixture-token'],
      ['tools/call', 'http', 'Bearer fixture-token'],
    ]);
  } finally {
    server.stop(true);
  }
});

test('MCP rejects case-insensitive Authorization overrides in probe and shared adapter before network', async () => {
  const { server, exchanges, url } = mcpEndpoint(toolResult(false));
  try {
    for (const name of ['Authorization', 'authorization', 'AUTHORIZATION']) {
      expect(() => probeOf(url, { [name]: 'never-print-header-secret' })).toThrow(
        'MCP Authorization is owned',
      );
      await expect(
        callMcpTool({
          clientName: 'fixture',
          url,
          token: 'fixture-token',
          tool: 'example_tool',
          arguments: {},
          requestHeaders: { [name]: 'never-print-header-secret' },
        }),
      ).rejects.toThrow('MCP Authorization is owned');
    }
    expect(exchanges).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test('reflected MCP failures hide header and bearer values', async () => {
  const header = 'secret-custom-header';
  const token = 'secret-bearer-token';
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new Response(
        `${request.headers.get('authorization')} ${request.headers.get('x-secret')}`,
        { status: 401 },
      ),
  });
  try {
    const failure = await probeOf(server.url.href, { 'X-Secret': header })
      .verify(probeContext({ MCP_TOKEN: token }))
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain('Error POSTing to endpoint');
    expect(Bun.inspect(failure)).not.toContain(header);
    expect(Bun.inspect(failure)).not.toContain(token);
  } finally {
    server.stop(true);
  }
});

test('a tool that answers with an error result fails the probe', async () => {
  const { server, url } = mcpEndpoint(toolResult(true));
  try {
    await expect(
      probeOf(url).verify(probeContext({ MCP_TOKEN: 'fixture-token' })),
    ).rejects.toThrow('MCP example_tool returned an error result');
  } finally {
    server.stop(true);
  }
});

test('a refused token fails the probe without printing it', async () => {
  const { server, url } = mcpEndpoint(() => new Response('denied', { status: 401 }));
  try {
    const refused = await probeOf(url)
      .verify(probeContext({ MCP_TOKEN: 'never-print-this-token' }))
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(Error);
    expect(String(refused)).not.toContain('never-print-this-token');
  } finally {
    server.stop(true);
  }
});

test('a missing token variable fails the probe before any request', async () => {
  const { server, exchanges, url } = mcpEndpoint(toolResult(false));
  try {
    await expect(probeOf(url).verify(probeContext({}))).rejects.toThrow(
      'Required probe env is missing: MCP_TOKEN',
    );
    expect(exchanges).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test('a tool that never answers is a bounded failure, and so is an endpoint nobody serves', async () => {
  const hanging = mcpEndpoint(() => new Promise<Response>(() => undefined));
  try {
    await expect(
      callMcpTool({
        clientName: 'timeout-fixture',
        url: hanging.url,
        token: 'fixture-token',
        tool: 'example_tool',
        arguments: {},
        timeoutMs: 300,
      }),
    ).rejects.toThrow();
  } finally {
    hanging.server.stop(true);
  }
  await expect(
    callMcpTool({
      clientName: 'unserved-fixture',
      url: hanging.url,
      token: 'fixture-token',
      tool: 'example_tool',
      arguments: {},
      timeoutMs: 300,
    }),
  ).rejects.toThrow();
});
