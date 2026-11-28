import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { z } from 'zod';
import type { HostAppsSnapshotResponse } from './node-read-contract.ts';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from './node-read-limits.ts';
import type { ResidentNodeReadRequest } from './node-read-request.ts';
import {
  HostAppsGzipEnvelopeMarkerSchema,
  type HostAppsGzipSnapshotResponse,
  HostAppsGzipSnapshotResponseSchema,
  ResponseBaseSchema,
} from './node-read-response-envelope.ts';

// Give the snapshot room for the new row metadata while bounding decompression on both transports.
const MAX_DECODED_SNAPSHOT_BYTES = 2 * MAX_RESIDENT_NODE_READ_RESPONSE_BYTES;
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export async function gzipHostAppsSnapshot(
  result: HostAppsSnapshotResponse['result'],
): Promise<HostAppsGzipSnapshotResponse['result'] | null> {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > MAX_DECODED_SNAPSHOT_BYTES) return null;
  return {
    schema: 'host-apps-snapshot-gzip/v1',
    base64: (await gzipAsync(json)).toString('base64'),
  };
}

export async function expandHostAppsSnapshot(
  raw: unknown,
  request: ResidentNodeReadRequest,
  signal?: AbortSignal,
): Promise<unknown> {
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

/** Old residents reject the extra request field before reserving the request ID. */
export async function requestHostAppsSnapshotGzip<Response>(
  request: ResidentNodeReadRequest,
  send: (request: ResidentNodeReadRequest) => Promise<Response>,
  rejectsGzip: (response: Response, requestId: string) => boolean,
): Promise<Response> {
  if (request.operation !== 'host-apps-snapshot') return send(request);
  const { acceptGzip: _acceptGzip, ...legacy } = request;
  const preferred = await send({ ...legacy, acceptGzip: true });
  return rejectsGzip(preferred, request.requestId) ? send(legacy) : preferred;
}

const InvalidResidentReadRequestSchema = ResponseBaseSchema.extend({
  status: z.literal('refused'),
  reason: z.literal('invalid-request'),
}).strict();

export function refusesHostAppsSnapshotGzip(raw: unknown, requestId: string): boolean {
  return InvalidResidentReadRequestSchema.safeParse(raw).data?.requestId === requestId;
}
