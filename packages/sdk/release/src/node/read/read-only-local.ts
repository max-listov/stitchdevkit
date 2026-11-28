import { MAX_RESIDENT_NODE_READ_RESPONSE_BYTES } from '../resident/node-read-limits.ts';
import { readResidentNodeFrame } from '../resident/node-read-transport.ts';
import type { NodeReadDelivery } from './read-only-client.ts';

export function createLocalResidentNodeReadDelivery(
  input: { socketPath?: string; timeoutMs?: number; maxResponseBytes?: number } = {},
): NodeReadDelivery {
  const maxResponseBytes =
    input.maxResponseBytes ?? MAX_RESIDENT_NODE_READ_RESPONSE_BYTES;
  if (maxResponseBytes <= 0) throw new Error('resident-node-read-response-limit-invalid');
  if (maxResponseBytes > MAX_RESIDENT_NODE_READ_RESPONSE_BYTES) {
    throw new Error('resident-node-read-response-limit-exceeds-owner');
  }
  const delivery: NodeReadDelivery = (request, context) =>
    readResidentNodeFrame(request, {
      socketPath: input.socketPath,
      timeoutMs: input.timeoutMs,
      maxResponseBytes,
      signal: context.signal,
    });
  return Object.assign(delivery, { maxResponseBytes });
}
