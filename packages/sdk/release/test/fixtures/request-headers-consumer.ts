import assert from 'node:assert/strict';
import {
  createHttpProbe,
  createJsonProbe,
  createSocketIoProbe,
} from 'stitchdevkit/release';
import { createMcpToolProbe } from 'stitchdevkit/release/probes/mcp';
import { z } from 'zod';
import { probeContext } from './probe-context.ts';

const methods: string[] = [];
const rpc = z.object({
  id: z.number().optional(),
  method: z.string(),
  params: z.object({ protocolVersion: z.string().optional() }).optional(),
});
const server = Bun.serve({
  port: 0,
  async fetch(request, server) {
    if (request.headers.get('x-forwarded-proto') !== 'http')
      return new Response('Invalid proxy origin', { status: 400 });
    if (new URL(request.url).pathname === '/socket.io/') {
      if (
        request.headers.get('host') !== 'service.example' ||
        request.headers.get('origin') !== 'http://service.example'
      )
        return new Response(null, { status: 400 });
      return server.upgrade(request) ? undefined : new Response(null, { status: 426 });
    }
    if (new URL(request.url).pathname !== '/mcp')
      return Response.json({ status: 'healthy' });
    if (request.headers.get('authorization') !== 'Bearer fixture-token')
      return new Response('denied', { status: 401 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const body = rpc.parse(await request.json());
    methods.push(body.method);
    if (body.method === 'notifications/initialized')
      return new Response(null, { status: 202 });
    const result =
      body.method === 'initialize'
        ? {
            protocolVersion: body.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1.0.0' },
          }
        : { content: [{ type: 'text', text: 'ok' }] };
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  },
  websocket: {
    open(socket) {
      socket.send(
        '0{"sid":"fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}',
      );
    },
    message() {},
  },
});
const requestHeaders = { 'X-Forwarded-Proto': 'http' };
const context = probeContext({ TOKEN: 'fixture-token' });
const base = {
  id: 'http',
  phase: 'public',
  url: server.url.href,
  expectedStatus: 200,
} satisfies Parameters<typeof createHttpProbe>[0];
try {
  await assert.rejects(createHttpProbe(base).verify(context), /returned 400/);
  await assert.rejects(createJsonProbe(base).verify(context), /returned 400/);
  await createHttpProbe({ ...base, requestHeaders, bodyIncludes: ['healthy'] }).verify(
    context,
  );
  await createJsonProbe({
    ...base,
    requestHeaders,
    equals: { status: 'healthy' },
  }).verify(context);
  const mcp = {
    id: 'mcp',
    phase: 'public',
    url: `${server.url.origin}/mcp`,
    tokenEnv: 'TOKEN',
    tool: 'read',
    arguments: {},
    requirement: 'required',
  } satisfies Parameters<typeof createMcpToolProbe>[0];
  await assert.rejects(createMcpToolProbe(mcp).verify(context), /Invalid proxy origin/);
  await createMcpToolProbe({ ...mcp, requestHeaders }).verify(context);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call']);
  assert.throws(
    () => createMcpToolProbe({ ...mcp, requestHeaders: { authorization: 'override' } }),
    /MCP Authorization is owned/,
  );
  const socket = {
    id: 'socket',
    phase: 'public',
    url: `ws://127.0.0.1:${server.port}/socket.io/?EIO=4&transport=websocket`,
  } satisfies Parameters<typeof createSocketIoProbe>[0];
  await assert.rejects(createSocketIoProbe(socket).verify(context), /handshake failed/);
  const socketHeaders = {
    ...requestHeaders,
    Host: 'service.example',
    Origin: 'http://service.example',
  };
  await createSocketIoProbe({ ...socket, requestHeaders: socketHeaders }).verify(context);
  await assert.rejects(
    createSocketIoProbe({
      ...socket,
      requestHeaders: { ...socketHeaders, Origin: 'http://other.example' },
    }).verify(context),
    /handshake failed/,
  );
  console.log(
    'public headers: HTTP JSON MCP Engine.IO positive/negative controls passed',
  );
} finally {
  server.stop(true);
}
