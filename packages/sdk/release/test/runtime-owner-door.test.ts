import { describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  createWireClient,
  LOCAL_API_VERSION,
  WireClientError,
  WireServiceError,
} from '@stitchwire/client';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { wireServiceFailureOf } from '../src/node/service/wire-service-failure.ts';
import { RuntimeOwnerRefusalError } from '../src/runtime/owner/owner-refusal.ts';
import { createRuntimeOwnerWireClient } from '../src/runtime/wire/owner-wire-client.ts';

const tempRoot = temporaryRoots();

const CallSchema = z.object({
  traceId: z.uuid(),
  to: z.literal('runtime-node'),
  service: z.literal('stitchdevkit.runtime-owner'),
  revision: z.literal('4'),
  operation: z.literal('list'),
  payload: z.string(),
});

/** Only the local door is simulated; the socket, SDK and owner fetch are real. */
async function fixture(reply: (call: z.infer<typeof CallSchema>) => unknown) {
  const root = await tempRoot('runtime-owner-door-');
  const calls: z.infer<typeof CallSchema>[] = [];
  const socketPath = path.join(root, 'wire.sock');
  const server = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe('/wire/services/invoke');
      const call = CallSchema.parse(await request.json());
      expect(request.headers.get('x-stitchwire-trace-id')).toBe(call.traceId);
      calls.push(call);
      return Response.json(reply(call));
    },
  });
  const wire = createWireClient({ socketPath });
  return {
    wire,
    calls,
    owner: createRuntimeOwnerWireClient({ client: wire, target: 'runtime-node' }),
    async close() {
      wire.close();
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

const response = {
  status: 'response',
  delivery: 'received',
  httpStatus: 200,
  payload: JSON.stringify({
    schema: 'runtime-catalog/v1',
    revision: 7,
    definitions: [],
    proposals: [],
  }),
};

describe('runtime owner through the current local door', () => {
  test('uses the current Door with correlated request headers and validates the owner payload', async () => {
    const f = await fixture((call) => ({
      v: LOCAL_API_VERSION,
      traceId: call.traceId,
      outcome: response,
    }));
    try {
      expect(await f.owner.list()).toEqual({
        schema: 'runtime-catalog/v1',
        revision: 7,
        definitions: [],
        proposals: [],
      });
      expect(f.calls).toHaveLength(1);
      expect(z.uuid().safeParse(f.calls[0]?.traceId).success).toBe(true);
    } finally {
      await f.close();
    }
  });

  test('keeps owner HTTP refusals separate from transport failures', async () => {
    const f = await fixture(() => ({
      v: LOCAL_API_VERSION,
      outcome: {
        ...response,
        httpStatus: 403,
        payload: JSON.stringify({ code: 'denied', reason: 'caller has no owner grant' }),
      },
    }));
    try {
      const error = await f.owner.list().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(RuntimeOwnerRefusalError);
      expect(error).toMatchObject({
        status: 403,
        outcome: 'denied',
        reason: 'caller has no owner grant',
      });
      expect(wireServiceFailureOf(error)).toBeNull();
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  test('preserves cancellation origin, phases and trace on a service failure without replay', async () => {
    const f = await fixture((call) => ({
      v: LOCAL_API_VERSION,
      traceId: call.traceId,
      outcome: {
        status: 'failure',
        code: 'cancelled',
        delivery: 'unknown',
        refusal: 'none',
        retryAfterMs: null,
        transportCause: null,
        cancellationOrigin: 'broker-shutdown',
        diagnostics: {
          traceId: call.traceId,
          requestId: crypto.randomUUID(),
          phases: [{ phase: 'terminal', elapsedMs: 12 }],
        },
      },
    }));
    try {
      const error = await f.owner.list().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(WireServiceError);
      expect(error).not.toBeInstanceOf(RuntimeOwnerRefusalError);
      expect(error).toMatchObject({ traceId: f.calls[0]?.traceId });
      expect(wireServiceFailureOf(error)).toMatchObject({
        code: 'cancelled',
        delivery: 'unknown',
        cancellationOrigin: 'broker-shutdown',
        diagnostics: {
          traceId: f.calls[0]?.traceId,
          phases: [{ phase: 'terminal', elapsedMs: 12 }],
        },
      });
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  test.each([
    { version: 6, outcome: response, code: 'version' },
    {
      version: LOCAL_API_VERSION,
      outcome: { ...response, delivery: 'invented' },
      code: 'invalid-response',
    },
  ])(
    'rejects incompatible or corrupt door result: $code',
    async ({ version, outcome, code }) => {
      const f = await fixture(() => ({ v: version, outcome }));
      try {
        const error = await f.owner.list().catch((value: unknown) => value);
        expect(error).toBeInstanceOf(WireClientError);
        expect(error).toMatchObject({
          code,
          delivery: 'unknown',
          metadata: { traceId: f.calls[0]?.traceId },
        });
        expect(wireServiceFailureOf(error)).toBeNull();
        expect(f.calls).toHaveLength(1);
      } finally {
        await f.close();
      }
    },
  );

  test('a closed local client refuses before dispatch with correlation intact', async () => {
    const f = await fixture(() => ({ v: LOCAL_API_VERSION, outcome: response }));
    try {
      f.wire.close();
      const error = await f.owner.list().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(WireClientError);
      expect(error).toMatchObject({
        code: 'closed',
        delivery: 'not-sent',
        metadata: { traceId: expect.any(String) },
      });
      expect(f.calls).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});
