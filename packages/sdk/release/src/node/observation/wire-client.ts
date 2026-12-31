import {
  createServiceFetch,
  type ServiceClientTrace,
  type WireClient,
} from '@stitchwire/client';
import { z } from 'zod';
import type { HostAppsLogSlice } from '../../host-apps/contract-events.ts';
import type { NodeReadDelivery } from '../read/read-only-client.ts';
import { requestHostAppsSnapshot } from '../resident/node-read-snapshot-encoding.ts';
import {
  createServiceOperationStream,
  type ServiceOperationStream,
} from '../service/service-operation-stream.ts';
import { type WorktreeFrame, WorktreeFrameSchema } from '../worktree/observer.ts';
import { HOST_APPS_LOG_FOLLOW, nodeObservationContract } from './contract.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from './descriptor.ts';

const NODE_OBSERVATION_BASE_URL = 'http://example.invalid';
const OldSnapshotInputRefusalSchema = z.object({
  error: z.object({ code: z.literal('VALIDATION_ERROR') }),
});

export function createNodeObservationWireDelivery(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
  /** Told how each call went on the wire, a failed one too: its id, how long it took and who ended it. */
  onTrace?: (trace: ServiceClientTrace) => void;
}): NodeReadDelivery {
  const fetchOwner = createServiceFetch(input.client, {
    to: input.target,
    descriptor: NODE_OBSERVATION_DESCRIPTOR,
    baseUrl: NODE_OBSERVATION_BASE_URL,
    ...(input.onTrace ? { onTrace: input.onTrace } : {}),
  });
  const delivery: NodeReadDelivery = async (request, options) => {
    const operation = NODE_OBSERVATION_DESCRIPTOR.operations.find(
      (entry) => entry.id === request.operation,
    );
    if (!operation) throw new Error('node-observation-operation-undeclared');
    const response = await requestHostAppsSnapshot(
      request,
      async ({ schema: _schema, operation: _operation, ...payload }) => {
        const reply = await fetchOwner(
          new Request(new URL(operation.path, NODE_OBSERVATION_BASE_URL).toString(), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: options.signal,
          }),
        );
        return { status: reply.status, body: await reply.json() };
      },
      ({ status, body }) =>
        status === 400 && OldSnapshotInputRefusalSchema.safeParse(body).success,
    );
    /* Read by the client, which takes a field of a later node; the schema of the node that writes does not. */
    return response.body;
  };
  Object.defineProperty(delivery, 'maxResponseBytes', {
    value: Math.max(
      ...NODE_OBSERVATION_DESCRIPTOR.operations.map(
        (operation) => operation.limits.responseBytes,
      ),
    ),
    enumerable: true,
  });
  return delivery;
}

export type NodeWorktreeObservation = ServiceOperationStream<WorktreeFrame>;

/**
 * Subscribe to one worktree on a node and read frames, over the published client.
 *
 * It exists because the reads had a delivery and the one stream did not, so a
 * consumer that wanted frames assembled the request from the descriptor itself —
 * the envelope, the SSE framing and the bound, written a second time outside the
 * package that declares all three. The framing is the transport's and the frame
 * schema is this package's; neither is a consumer's to restate.
 *
 * The buffer is bounded by the frame bound the operation declares. Without it a
 * stream that never produces a delimiter is an unbounded string in the reader's
 * memory, which is the same defect as an unbounded response and harder to see.
 */
export function observeNodeWorktree(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
  root: string;
  witnesses?: readonly string[];
  requestId?: string;
  signal?: AbortSignal;
}): NodeWorktreeObservation {
  const endpoint = nodeObservationContract.endpoints['worktree-observe'];
  return createServiceOperationStream({
    open: (signal) =>
      postNodeObservation(
        input,
        'worktree-observe',
        {
          requestId: input.requestId ?? crypto.randomUUID(),
          root: input.root,
          witnesses: [...(input.witnesses ?? [])],
        },
        signal,
      ),
    item: WorktreeFrameSchema,
    maxFrameBytes: endpoint.stream.maxFrameBytes,
    ...(input.signal ? { signal: input.signal } : {}),
    name: 'node-worktree-observation',
  });
}

export type HostAppsLogStream = ServiceOperationStream<HostAppsLogSlice>;

/**
 * Be sent the log of one managed application, a slice each time it writes.
 *
 * The first frame comes at once and carries a cursor also when it has no lines; a quiet
 * application sends nothing more. `gap`, `expired` and `unavailable` are last: read again without
 * a cursor. The node ends the stream after ten minutes at most, while the last cursor is still
 * kept, so the next stream opened with it goes on where this one stopped.
 */
export function followHostAppsLogs(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
  /** The application, by its full selector, its alias or `alias/process`. */
  app: string;
  lines?: number;
  cursor?: string;
  requestId?: string;
  signal?: AbortSignal;
}): HostAppsLogStream {
  const endpoint = nodeObservationContract.endpoints[HOST_APPS_LOG_FOLLOW];
  const payload = endpoint.input.parse({
    requestId: input.requestId ?? crypto.randomUUID(),
    target: input.app,
    ...(input.lines === undefined ? {} : { lines: input.lines }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  });
  return createServiceOperationStream({
    open: (signal) => postNodeObservation(input, HOST_APPS_LOG_FOLLOW, payload, signal),
    item: endpoint.stream.item,
    maxFrameBytes: endpoint.stream.maxFrameBytes,
    ...(input.signal ? { signal: input.signal } : {}),
    name: 'host-apps-log-follow',
  });
}

/** Open one streaming operation of the node's observation service. */
function postNodeObservation(
  input: { client: Pick<WireClient, 'invokeService' | 'stream'>; target: string },
  operation: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<Response> {
  const declared = NODE_OBSERVATION_DESCRIPTOR.operations.find(
    (entry) => entry.id === operation,
  );
  if (!declared) throw new Error('node-observation-operation-undeclared');
  const fetchOwner = createServiceFetch(input.client, {
    to: input.target,
    descriptor: NODE_OBSERVATION_DESCRIPTOR,
    baseUrl: NODE_OBSERVATION_BASE_URL,
  });
  return fetchOwner(
    new Request(new URL(declared.path, NODE_OBSERVATION_BASE_URL).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }),
  );
}
