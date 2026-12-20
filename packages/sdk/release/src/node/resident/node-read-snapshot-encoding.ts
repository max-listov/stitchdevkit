import { promisify } from 'node:util';
import { gunzip, gzipSync } from 'node:zlib';
import { z } from 'zod';
import {
  NODE_SNAPSHOT_GZIP_SCHEMA_ID,
  type NodeSnapshotWriter,
} from '../snapshot/contract.ts';
import type { HostAppsSnapshotResponse } from './node-read-contract.ts';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from './node-read-limits.ts';
import type { ResidentNodeReadRequest } from './node-read-request.ts';
import {
  HostAppsGzipEnvelopeMarkerSchema,
  type HostAppsGzipSnapshotResponse,
  HostAppsGzipSnapshotResponseSchema,
  NodeSnapshotGzipEnvelopeMarkerSchema,
  type NodeSnapshotGzipResponse,
  NodeSnapshotGzipResponseSchema,
  ResponseBaseSchema,
} from './node-read-response-envelope.ts';
import type {
  HostAppsSnapshotV2Response,
  HostAppsSnapshotV3Response,
} from './node-read-snapshot-version.ts';

// Give the snapshot room for the new row metadata while bounding decompression on both transports.
const MAX_DECODED_SNAPSHOT_BYTES = 2 * MAX_RESIDENT_NODE_READ_RESPONSE_BYTES;
/*
 * The reader expands asynchronously, so its timeout still ends an expansion that would not stop. The
 * resident compresses synchronously: Bun's asynchronous zlib took 11 to 22 ms of a core to compress
 * a 144 KB node snapshot that `gzipSync` compresses to the same bytes in under one, for every
 * snapshot read, and what it compresses is bounded by the decoded limit.
 */
const gunzipAsync = promisify(gunzip);

export async function gzipHostAppsSnapshot(
  result:
    | HostAppsSnapshotResponse['result']
    | HostAppsSnapshotV3Response['result']
    | HostAppsSnapshotV2Response['result'],
): Promise<HostAppsGzipSnapshotResponse['result'] | null> {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > MAX_DECODED_SNAPSHOT_BYTES) return null;
  return {
    schema: 'host-apps-snapshot-gzip/v1',
    base64: gzipSync(json).toString('base64'),
  };
}

export async function gzipNodeSnapshot(
  result: NodeSnapshotWriter,
): Promise<NodeSnapshotGzipResponse['result'] | null> {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > MAX_DECODED_SNAPSHOT_BYTES) return null;
  return {
    schema: NODE_SNAPSHOT_GZIP_SCHEMA_ID,
    base64: gzipSync(json).toString('base64'),
  };
}

export async function expandHostAppsSnapshot(
  raw: unknown,
  request: ResidentNodeReadRequest,
  signal?: AbortSignal,
): Promise<unknown> {
  if (NodeSnapshotGzipEnvelopeMarkerSchema.safeParse(raw).success) {
    const envelope = NodeSnapshotGzipResponseSchema.parse(raw);
    if (
      request.operation !== envelope.operation ||
      envelope.requestId !== request.requestId
    )
      throw new Error('resident-node-read-gzip-response-mismatch');
    signal?.throwIfAborted();
    const decoded = await gunzipAsync(Buffer.from(envelope.result.base64, 'base64'), {
      maxOutputLength: MAX_DECODED_SNAPSHOT_BYTES,
    });
    signal?.throwIfAborted();
    return { ...envelope, result: JSON.parse(decoded.toString('utf8')) };
  }
  if (!HostAppsGzipEnvelopeMarkerSchema.safeParse(raw).success) return raw;
  const envelope = HostAppsGzipSnapshotResponseSchema.parse(raw);
  if (
    request.operation !== envelope.operation ||
    envelope.requestId !== request.requestId
  )
    throw new Error('resident-node-read-gzip-response-mismatch');
  signal?.throwIfAborted();
  const decoded = await gunzipAsync(Buffer.from(envelope.result.base64, 'base64'), {
    maxOutputLength: MAX_DECODED_SNAPSHOT_BYTES,
  });
  signal?.throwIfAborted();
  return { ...envelope, result: JSON.parse(decoded.toString('utf8')) };
}

/**
 * Asks for the snapshot the way this reader reads it best, and less of it from a resident that
 * does not know a field or version: old residents reject an unknown request field or literal
 * before reserving the request ID. First `v4` compressed, then `v3` compressed, then compressed
 * (a resident before 0.310.0, which answers `v2`), then legacy uncompressed.
 */
export async function requestHostAppsSnapshot<Response>(
  request: ResidentNodeReadRequest,
  send: (request: ResidentNodeReadRequest) => Promise<Response>,
  rejectsField: (response: Response, requestId: string) => boolean,
): Promise<Response> {
  if (request.operation !== 'host-apps-snapshot') return send(request);
  const { acceptGzip: _acceptGzip, snapshotSchema: _snapshotSchema, ...legacy } = request;
  const attempts: ResidentNodeReadRequest[] = [
    { ...legacy, acceptGzip: true, snapshotSchema: 'host-apps-snapshot/v4' },
    { ...legacy, acceptGzip: true, snapshotSchema: 'host-apps-snapshot/v3' },
    { ...legacy, acceptGzip: true },
    legacy,
  ];
  let response = await send(attempts[0] ?? legacy);
  for (const attempt of attempts.slice(1)) {
    if (!rejectsField(response, request.requestId)) return response;
    response = await send(attempt);
  }
  return response;
}

const InvalidResidentReadRequestSchema = ResponseBaseSchema.extend({
  status: z.literal('refused'),
  reason: z.literal('invalid-request'),
}).strict();

export function refusesHostAppsSnapshotField(raw: unknown, requestId: string): boolean {
  return InvalidResidentReadRequestSchema.safeParse(raw).data?.requestId === requestId;
}
