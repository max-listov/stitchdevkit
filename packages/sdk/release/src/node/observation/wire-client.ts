import { createServiceFetch, type WireClient } from '@stitchwire/client';
import { z } from 'zod';
import type { NodeReadDelivery } from '../read/read-only-client.ts';
import { ResidentNodeReadWireResponseSchema } from '../resident/node-read-contract.ts';
import { requestHostAppsSnapshotGzip } from '../resident/node-read-snapshot-encoding.ts';
import {
  createServiceOperationStream,
  type ServiceOperationStream,
} from '../service/service-operation-stream.ts';
import { type WorktreeFrame, WorktreeFrameSchema } from '../worktree/observer.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from './descriptor.ts';

const NODE_OBSERVATION_BASE_URL = 'http://example.invalid';
const OldSnapshotInputRefusalSchema = z.object({
  error: z.object({ code: z.literal('VALIDATION_ERROR') }),
});

export function createNodeObservationWireDelivery(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
}): NodeReadDelivery {
  const fetchOwner = createServiceFetch(input.client, {
    to: input.target,
    descriptor: NODE_OBSERVATION_DESCRIPTOR,
    baseUrl: NODE_OBSERVATION_BASE_URL,
  });
  const delivery: NodeReadDelivery = async (request, options) => {
    const operation = NODE_OBSERVATION_DESCRIPTOR.operations.find(
      (entry) => entry.id === request.operation,
    );
    if (!operation) throw new Error('node-observation-operation-undeclared');
    const response = await requestHostAppsSnapshotGzip(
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
    return ResidentNodeReadWireResponseSchema.parse(response.body);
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
  const declared = NODE_OBSERVATION_DESCRIPTOR.operations.find(
    (entry) => entry.id === 'worktree-observe',
  );
  if (!declared) throw new Error('node-observation-operation-undeclared');
  const operation = declared;
  const fetchOwner = createServiceFetch(input.client, {
    to: input.target,
    descriptor: NODE_OBSERVATION_DESCRIPTOR,
    baseUrl: NODE_OBSERVATION_BASE_URL,
  });
  return createServiceOperationStream({
    open: (signal) =>
      fetchOwner(
        new Request(new URL(operation.path, NODE_OBSERVATION_BASE_URL).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: input.requestId ?? crypto.randomUUID(),
            root: input.root,
            witnesses: [...(input.witnesses ?? [])],
          }),
          signal,
        }),
      ),
    item: WorktreeFrameSchema,
    maxFrameBytes: operation.limits.responseBytes,
    ...(input.signal ? { signal: input.signal } : {}),
    name: 'node-worktree-observation',
  });
}
