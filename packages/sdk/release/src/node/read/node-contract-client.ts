import {
  NODE_RELEASE_HISTORY_READ,
  type NodeReleaseHistoryPage,
  type NodeReleaseHistoryReadInput,
} from '../../release-history/contract.ts';
import {
  NODE_EVENTS_READ,
  type NodeEventPage,
  type NodeEventsReadInput,
} from '../events/contract.ts';
import type { NodeEventCursor } from '../events/cursor.ts';
import {
  NODE_TARGET_LOG_READ,
  type NodeTargetLogPage,
  type NodeTargetLogReadInput,
} from '../logs/contract.ts';
import {
  NODE_ROUTE_LOGS_READ,
  type NodeRouteLogsPage,
  type NodeRouteLogsReadInput,
} from '../route-logs/contract.ts';
import {
  NODE_SNAPSHOT_READ,
  type NodeSnapshot,
  type NodeSnapshotReadInput,
} from '../snapshot/contract.ts';
import { type NodeReadOnlyClient, nodeReadRequest } from './read-only-client.ts';
import type {
  CompatibleResidentNodeRead,
  CompatibleResidentNodeReadFailure,
} from './read-only-contract.ts';

export type NodeContractReadOutcome<Data> =
  | { readonly status: 'ok'; readonly data: Data; readonly requestId: string }
  | {
      readonly status: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'unsupported-operation'
        | 'request-id-conflict'
        | 'request-oversized';
      readonly requestId: string;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: 'overloaded' | 'operation-failed' | 'response-oversized';
      readonly requestId: string;
    }
  | {
      readonly status: 'transport-error';
      readonly detail: string;
      readonly failure?: CompatibleResidentNodeReadFailure;
    };

function mapFailureOutcome<Data>(
  reply: CompatibleResidentNodeRead,
): NodeContractReadOutcome<Data> {
  if (reply.status === 'supported') {
    if (reply.response.status === 'refused') {
      return {
        status: 'refused',
        reason: reply.response.reason,
        requestId: reply.response.requestId,
      };
    }
    if (reply.response.status === 'unavailable') {
      return {
        status: 'unavailable',
        reason: reply.response.reason,
        requestId: reply.response.requestId,
      };
    }
    return {
      status: 'transport-error',
      detail: `unexpected operation ${reply.response.operation}`,
    };
  }
  if (reply.status === 'malformed') {
    return {
      status: 'transport-error',
      detail: reply.detail,
      failure: reply.failure,
    };
  }
  return {
    status: 'transport-error',
    detail: reply.status,
  };
}

/** Reads the unified multi-section `node-snapshot/v1` through a read-only client. */
export async function readNodeSnapshot(
  client: NodeReadOnlyClient,
  input: NodeSnapshotReadInput = {},
  options: { signal?: AbortSignal } = {},
): Promise<NodeContractReadOutcome<NodeSnapshot>> {
  const request = nodeReadRequest({
    operation: NODE_SNAPSHOT_READ,
    ...input,
  });
  const reply = await client.call(request, options);
  if (
    reply.status === 'supported' &&
    reply.response.status === 'ok' &&
    reply.response.operation === NODE_SNAPSHOT_READ
  ) {
    return {
      status: 'ok',
      data: reply.response.result,
      requestId: reply.response.requestId,
    };
  }
  return mapFailureOutcome(reply);
}

/** Reads one page (or single long-poll wait) from the node-wide event stream. */
export async function readNodeEvents(
  client: NodeReadOnlyClient,
  input: NodeEventsReadInput = {},
  options: { signal?: AbortSignal } = {},
): Promise<NodeContractReadOutcome<NodeEventPage>> {
  const request = nodeReadRequest({
    operation: NODE_EVENTS_READ,
    ...input,
  });
  const reply = await client.call(request, options);
  if (
    reply.status === 'supported' &&
    reply.response.status === 'ok' &&
    reply.response.operation === NODE_EVENTS_READ
  ) {
    return {
      status: 'ok',
      data: reply.response.result,
      requestId: reply.response.requestId,
    };
  }
  return mapFailureOutcome(reply);
}

/**
 * Follows the node-wide event stream continuously from `after` using stateless cursors.
 * Yields each `NodeContractReadOutcome<NodeEventPage>` and terminates cleanly on `gap`,
 * refusal, transport error, or `signal` abort so the caller can re-baseline with
 * `readNodeSnapshot`.
 */
export async function* followNodeEvents(
  client: NodeReadOnlyClient,
  input: Omit<NodeEventsReadInput, 'after'> & { after?: NodeEventCursor | null } = {},
  options: { signal?: AbortSignal } = {},
): AsyncGenerator<NodeContractReadOutcome<NodeEventPage>, void, void> {
  let cursor: NodeEventCursor | null = input.after ?? null;
  while (!options.signal?.aborted) {
    const outcome = await readNodeEvents(
      client,
      {
        ...input,
        after: cursor,
      },
      options,
    );
    yield outcome;
    if (outcome.status !== 'ok') return;
    if (outcome.data.status === 'gap') return;
    if (outcome.data.nextCursor !== null) {
      cursor = outcome.data.nextCursor;
    }
  }
}

/** Reads journald logs for a declared target using stateless `tl1_` cursors. */
export async function readTargetLog(
  client: NodeReadOnlyClient,
  input: NodeTargetLogReadInput,
  options: { signal?: AbortSignal } = {},
): Promise<NodeContractReadOutcome<NodeTargetLogPage>> {
  const request = nodeReadRequest({
    operation: NODE_TARGET_LOG_READ,
    ...input,
  });
  const reply = await client.call(request, options);
  if (
    reply.status === 'supported' &&
    reply.response.status === 'ok' &&
    reply.response.operation === NODE_TARGET_LOG_READ
  ) {
    return {
      status: 'ok',
      data: reply.response.result,
      requestId: reply.response.requestId,
    };
  }
  return mapFailureOutcome(reply);
}

/** Reads bounded L7 HTTP request logs and optional sliding metrics using stateless `rl1_` cursors. */
export async function readRouteLogs(
  client: NodeReadOnlyClient,
  input: NodeRouteLogsReadInput = {},
  options: { signal?: AbortSignal } = {},
): Promise<NodeContractReadOutcome<NodeRouteLogsPage>> {
  const request = nodeReadRequest({
    operation: NODE_ROUTE_LOGS_READ,
    ...input,
  });
  const reply = await client.call(request, options);
  if (
    reply.status === 'supported' &&
    reply.response.status === 'ok' &&
    reply.response.operation === NODE_ROUTE_LOGS_READ
  ) {
    return {
      status: 'ok',
      data: reply.response.result,
      requestId: reply.response.requestId,
    };
  }
  return mapFailureOutcome(reply);
}

/**
 * Reads the releases a machine made, deployments and publications alike. Without `after` it is a page of
 * the list, the newest first, and `nextCursor` asks for the next one. With `after` it is what changed since
 * that `mark`, the oldest change first, and `null` asks for everything: hand each page's `mark` back until a
 * page is empty.
 */
export async function readReleaseHistoryPage(
  client: NodeReadOnlyClient,
  input: NodeReleaseHistoryReadInput = {},
  options: { signal?: AbortSignal } = {},
): Promise<NodeContractReadOutcome<NodeReleaseHistoryPage>> {
  const request = nodeReadRequest({
    operation: NODE_RELEASE_HISTORY_READ,
    ...input,
  });
  const reply = await client.call(request, options);
  if (
    reply.status === 'supported' &&
    reply.response.status === 'ok' &&
    reply.response.operation === NODE_RELEASE_HISTORY_READ
  ) {
    return {
      status: 'ok',
      data: reply.response.result,
      requestId: reply.response.requestId,
    };
  }
  return mapFailureOutcome(reply);
}
