import { expect, test } from 'bun:test';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';

test('delivery cannot replace the private request identity used for correlation', async () => {
  const request = nodeReadRequest({ operation: 'node-targets-read' });
  const requestId = request.requestId;
  const client = createNodeReadOnlyClient({
    delivery: async (delivered) => {
      delivered.requestId = '11111111-1111-4111-8111-111111111111';
      return {
        schema: 'resident-node-read-response/v1',
        requestId: delivered.requestId,
        status: 'refused',
        reason: 'invalid-request',
      };
    },
  });
  expect(await client.call(request)).toMatchObject({
    status: 'malformed',
    detail: 'response-id-mismatch',
  });
  expect(request.requestId).toBe(requestId);
});

test('delivery cannot replace the private operation used for correlation', async () => {
  const request = nodeReadRequest({ operation: 'node-targets-read' });
  const client = createNodeReadOnlyClient({
    delivery: async (delivered) => {
      Object.assign(delivered, { operation: 'host-apps-snapshot' });
      return {
        schema: 'resident-node-read-response/v1',
        requestId: delivered.requestId,
        status: 'ok',
        operation: delivered.operation,
        result: {
          schema: 'host-apps-snapshot/v2',
          catalogRevision: 0,
          revisionSha256: 'a'.repeat(64),
          capturedAt: '2026-10-02T11:26:15.000Z',
          outcome: 'ok',
          rows: [],
          errors: [],
        },
      };
    },
  });
  expect(await client.call(request)).toMatchObject({
    status: 'malformed',
    detail: 'response-operation-mismatch',
  });
  expect(request.operation).toBe('node-targets-read');
});

test('unchanged matching response stays supported', async () => {
  const request = nodeReadRequest({ operation: 'node-targets-read' });
  const client = createNodeReadOnlyClient({
    delivery: async (delivered) => ({
      schema: 'resident-node-read-response/v1',
      requestId: delivered.requestId,
      status: 'refused',
      reason: 'invalid-request',
    }),
  });
  expect(await client.call(request)).toMatchObject({ status: 'supported' });
});

test('an asset response can add fields and must echo the requested digest', async () => {
  const sha256 = 'a'.repeat(64);
  const request = nodeReadRequest({
    operation: 'host-apps-presentation-asset-read',
    sha256,
  });
  const reply = (overrides: { sha256?: string; bytes?: number }) =>
    createNodeReadOnlyClient({
      delivery: async (delivered) => ({
        schema: 'resident-node-read-response/v1',
        requestId: delivered.requestId,
        status: 'ok',
        operation: delivered.operation,
        result: {
          schema: 'host-apps-presentation-asset/v1',
          status: 'resolved',
          sha256,
          bytes: 3,
          base64: 'AQID',
          mediaType: 'image/png',
          future: true,
          ...overrides,
        },
      }),
    }).call(request);
  expect(await reply({})).toMatchObject({
    status: 'supported',
    response: { result: { sha256, future: true } },
  });
  expect(await reply({ bytes: 2 })).toMatchObject({
    status: 'malformed',
    detail: 'response-contract-invalid',
  });
  expect(await reply({ sha256: 'b'.repeat(64) })).toMatchObject({
    status: 'malformed',
    failure: {
      category: 'correlation',
      code: 'response-selector-mismatch',
      path: 'result.sha256',
    },
  });
});
