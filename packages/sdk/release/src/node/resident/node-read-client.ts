import { randomUUID } from 'node:crypto';
import {
  type ResidentNodeReadResponse,
  ResidentNodeReadResponseSchema,
} from './node-read-contract.ts';
import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from './node-read-limits.ts';
import {
  type ResidentNodeReadRequest,
  ResidentNodeReadRequestSchema,
} from './node-read-request.ts';
import { expandHostAppsSnapshot } from './node-read-snapshot-encoding.ts';
import { liftHostAppsSnapshotResponse } from './node-read-snapshot-version.ts';
import { readResidentNodeFrame } from './node-read-transport.ts';

export async function callResidentNodeRead(
  rawRequest: ResidentNodeReadRequest,
  input: {
    socketPath?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ResidentNodeReadResponse> {
  const request = ResidentNodeReadRequestSchema.parse(rawRequest);
  const raw = await readResidentNodeFrame(request, {
    socketPath: input.socketPath,
    timeoutMs: input.timeoutMs,
    maxResponseBytes: input.maxResponseBytes ?? MAX_RESIDENT_NODE_READ_RESPONSE_BYTES,
    signal: input.signal,
  });
  const response = ResidentNodeReadResponseSchema.parse(
    liftHostAppsSnapshotResponse(
      await expandHostAppsSnapshot(raw, request, input.signal),
    ),
  );
  if (response.requestId !== request.requestId) {
    throw new Error('resident-node-read-response-id-mismatch');
  }
  if (response.status === 'ok' && response.operation !== request.operation) {
    throw new Error('resident-node-read-response-operation-mismatch');
  }
  return response;
}

export function residentNodeReadRequest(
  operation:
    | { operation: 'host-apps-snapshot' }
    | {
        operation: 'host-app-failure-read';
        target: string;
        after: string | null;
        limit: number;
      }
    | { operation: 'node-targets-read' }
    | { operation: 'node-execution-capability-read' }
    | { operation: 'node-dev-stands-read' }
    | { operation: 'node-traffic-switch-read' }
    | {
        operation: 'node-release-observation-read';
        after: string | null;
        limit: number;
        includeSourceEvidence?: boolean;
      }
    | {
        operation: 'node-release-live-log-read';
        reference: string;
        after?: string | null;
        maxBytes?: number;
        maxLines?: number;
      },
): ResidentNodeReadRequest {
  return ResidentNodeReadRequestSchema.parse({
    schema: 'resident-node-read-request/v1',
    requestId: randomUUID(),
    ...operation,
  });
}
