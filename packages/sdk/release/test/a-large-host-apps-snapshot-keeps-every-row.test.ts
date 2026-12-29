import { expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { LOCAL_API_VERSION } from '@stitchwire/client/contracts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_RESPONSE_BYTES,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import { createNodeObservationWireDelivery } from '../src/node/observation/wire-client.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { callResidentNodeRead } from '../src/node/resident/node-read-client.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from '../src/node/resident/node-read-limits.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { liftHostAppsSnapshotResponse } from '../src/node/resident/node-read-snapshot-version.ts';
import { readResidentSocketFrame } from '../src/node/resident/socket-frame.ts';
import {
  createPresentationNodeFixture,
  PNG,
  sha256,
  writeNodeProfile,
} from './fixtures/host-apps-presentation.ts';

/**
 * These tests judge the size of an answer and not its speed. The two seconds a reader waits by default
 * ran out while the whole machine stood still, and the red said nothing about a row that was lost.
 */
const READ_WITHIN_MS = 30_000;

async function startLargeCatalog(targetCount: number) {
  const { root, catalogFile, releaseRoot } = await createPresentationNodeFixture(
    { version: 1, icon: 'lucide:rocket', asset: 'docs/face.png' },
    { targetCount },
  );
  await Bun.write(path.join(releaseRoot, 'docs/face.png'), PNG);
  return {
    operator: createHostAppsOperator({ catalogFile }),
    service: await startResidentNodeReadService({
      socketPath: path.join(root, 'read.sock'),
      httpSocketPath: path.join(root, 'http.sock'),
      profileFile: await writeNodeProfile(root, catalogFile),
    }),
  };
}

function postSnapshot(socketPath: string, payload: string) {
  const body = JSON.stringify({
    v: 1,
    id: crypto.randomUUID(),
    caller: 'snapshot-reader',
    service: NODE_OBSERVATION_SERVICE,
    revision: NODE_OBSERVATION_REVISION,
    operation: 'host-apps-snapshot',
    payload,
  });
  return new Promise<{ httpStatus: number; payload: string }>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: NODE_OBSERVATION_INGRESS_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () =>
          resolve({
            httpStatus: response.statusCode ?? 0,
            payload: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.once('error', reject);
    request.end(body);
  });
}

function faceDigests(snapshot: unknown) {
  return HostAppsSnapshotSchema.parse(snapshot).rows.map(({ presentation }) =>
    presentation?.asset?.status === 'available' ? presentation.asset.sha256 : null,
  );
}

test('HTTP reads a large catalogue in full and retains the conditional revision', async () => {
  const targetCount = 580;
  const { service, operator } = await startLargeCatalog(targetCount);
  try {
    const local = await operator.snapshot();
    expect(Buffer.byteLength(JSON.stringify(local))).toBeGreaterThan(
      NODE_OBSERVATION_MAX_RESPONSE_BYTES,
    );
    const legacy = await postSnapshot(
      service.httpSocketPath,
      JSON.stringify({ requestId: crypto.randomUUID() }),
    );
    /* Asked without `snapshotSchema`, the node answers `v2`, which a reader of this DevKit lifts. */
    const plain = ResidentNodeReadResponseSchema.parse(
      liftHostAppsSnapshotResponse(JSON.parse(legacy.payload)),
    );
    if (plain.status !== 'ok') throw new Error(`legacy read: ${plain.reason}`);
    expect(faceDigests(plain.result)).toEqual(Array(targetCount).fill(null));
    expect(Buffer.byteLength(legacy.payload)).toBeLessThanOrEqual(
      NODE_OBSERVATION_MAX_RESPONSE_BYTES,
    );

    const wireBytes: number[] = [];
    const client = createNodeReadOnlyClient({
      delivery: createNodeObservationWireDelivery({
        target: 'fixture-node',
        client: {
          invokeService: async (call) => {
            const reply = await postSnapshot(service.httpSocketPath, call.payload);
            wireBytes.push(Buffer.byteLength(reply.payload));
            return {
              v: LOCAL_API_VERSION,
              traceId: call.traceId ?? crypto.randomUUID(),
              outcome: { status: 'response', delivery: 'received', ...reply },
            };
          },
          stream: () => {
            throw new Error('snapshot is a unary read');
          },
        },
      }),
    });
    const baseline = nodeReadRequest({
      operation: 'host-apps-snapshot',
      knownRevision: null,
    });
    const full = await client.call(baseline);
    if (
      full.status !== 'supported' ||
      full.response.status !== 'ok' ||
      full.response.operation !== 'host-apps-snapshot' ||
      full.response.result.schema !== 'host-apps-conditional-read/v1' ||
      full.response.result.status !== 'full'
    )
      throw new Error(`unexpected conditional read: ${full.status}`);
    const { snapshot, revision } = full.response.result;
    expect(faceDigests(snapshot)).toEqual(Array(targetCount).fill(sha256(PNG)));
    const replay = await callResidentNodeRead(baseline, {
      socketPath: service.socketPath,
      timeoutMs: READ_WITHIN_MS,
    });
    expect(replay).toMatchObject(full.response);
    expect(
      await callResidentNodeRead(
        { ...baseline, knownRevision: revision },
        { socketPath: service.socketPath, timeoutMs: READ_WITHIN_MS },
      ),
    ).toMatchObject({ status: 'refused', reason: 'request-id-conflict' });
    expect(
      await client.call(
        nodeReadRequest({ operation: 'host-apps-snapshot', knownRevision: revision }),
      ),
    ).toMatchObject({
      status: 'supported',
      response: { result: { status: 'unchanged', revision } },
    });
    expect(wireBytes).toHaveLength(2);
    expect(wireBytes[0]).toBeLessThanOrEqual(NODE_OBSERVATION_MAX_RESPONSE_BYTES);
    expect(wireBytes[1]).toBeLessThan(512);
  } finally {
    await service.close();
  }
});

test('apps list prints a full catalogue larger than a Unix response frame', async () => {
  const targetCount = 2500;
  const { service, operator } = await startLargeCatalog(targetCount);
  const { socketPath } = service;
  try {
    const legacy = ResidentNodeReadResponseSchema.parse(
      liftHostAppsSnapshotResponse(
        await readResidentSocketFrame(
          nodeReadRequest({ operation: 'host-apps-snapshot' }),
          { socketPath, timeoutMs: READ_WITHIN_MS },
        ),
      ),
    );
    if (legacy.status !== 'ok') throw new Error(`legacy read: ${legacy.reason}`);
    expect(faceDigests(legacy.result)).toEqual(Array(targetCount).fill(null));
    let stdout = '';
    let stderr = '';
    const exitCode = await runHostAppsCli({
      args: ['list', '--json'],
      operator,
      isTTY: false,
      write: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
      residentRead: (request, options) =>
        callResidentNodeRead(request, {
          ...options,
          socketPath,
          timeoutMs: READ_WITHIN_MS,
        }),
    });
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(
      MAX_RESIDENT_NODE_READ_RESPONSE_BYTES,
    );
    expect(faceDigests(JSON.parse(stdout))).toEqual(Array(targetCount).fill(sha256(PNG)));
  } finally {
    await service.close();
  }
});

test('the SDK enforces the expansion limit before parsing compressed JSON', async () => {
  const base64 = gzipSync(' '.repeat(8 * 1_048_576 + 1)).toString('base64');
  const read = (timeoutMs: number) =>
    createNodeReadOnlyClient({
      timeoutMs,
      delivery: async ({ requestId }) => ({
        schema: 'resident-node-read-response/v1',
        requestId,
        operation: 'host-apps-snapshot',
        status: 'ok',
        result: { schema: 'host-apps-snapshot-gzip/v1', base64 },
      }),
    }).call(nodeReadRequest({ operation: 'host-apps-snapshot' }));
  expect(await read(2_000)).toMatchObject({
    status: 'malformed',
    failure: { category: 'limit', code: 'response-oversized' },
  });
  expect(await read(5)).toMatchObject({
    status: 'malformed',
    failure: { category: 'transport', code: 'timeout' },
  });
});
