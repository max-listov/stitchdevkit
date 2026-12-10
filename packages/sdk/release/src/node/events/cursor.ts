import { z } from 'zod';

/*
 * Stateless cursor for the node-wide event stream (`node-events-read`).
 *
 * Format: `ne1_<16-hex-epoch>_<sequence>`.
 * - `epoch` is generated randomly when the event journal directory is initialized, so a wiped or
 *   reinstalled state root is always reported as `gap: epoch-changed` rather than silently
 *   replaying or skipping sequence numbers.
 * - `sequence` is a monotonically increasing 1-based integer within that epoch.
 *
 * Pure browser-safe module: imports `zod` only.
 */

export const NODE_EVENT_EPOCH_PATTERN = /^[0-9a-f]{16}$/;
export const NODE_EVENT_CURSOR_PATTERN = /^ne1_([0-9a-f]{16})_(0|[1-9][0-9]{0,14})$/;

export const NodeEventEpochSchema = z.string().regex(NODE_EVENT_EPOCH_PATTERN);
export type NodeEventEpoch = z.infer<typeof NodeEventEpochSchema>;

export const NodeEventCursorSchema = z.string().regex(NODE_EVENT_CURSOR_PATTERN);
export type NodeEventCursor = z.infer<typeof NodeEventCursorSchema>;

export interface ParsedNodeEventCursor {
  readonly epoch: string;
  readonly sequence: number;
}

export function formatNodeEventCursor(epoch: string, sequence: number): NodeEventCursor {
  if (!NODE_EVENT_EPOCH_PATTERN.test(epoch)) {
    throw new Error(`Invalid node event epoch: ${epoch}`);
  }
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error(`Invalid node event sequence: ${sequence}`);
  }
  return `ne1_${epoch}_${sequence}`;
}

export function parseNodeEventCursor(raw: string): ParsedNodeEventCursor | null {
  const match = NODE_EVENT_CURSOR_PATTERN.exec(raw);
  if (!match) return null;
  const epoch = match[1];
  const seqText = match[2];
  if (epoch === undefined || seqText === undefined) return null;
  const sequence = Number(seqText);
  if (!Number.isSafeInteger(sequence) || sequence < 0) return null;
  return { epoch, sequence };
}
