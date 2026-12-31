import { serviceCaller } from '@stitchwire/client/server';
import { AppError, implement } from 'stitchkit/server';
import { followHostAppsLog } from '../../host-apps/log-follow.ts';
import type { LogSubscriptions } from '../../log-follow/subscriptions.ts';
import { NODE_RELEASE_HISTORY_READ } from '../../release-history/contract.ts';
import { NODE_TRAFFIC_SWITCH_READ } from '../../traffic-switch/node-report.ts';
import { NODE_DEV_STANDS_READ } from '../dev-stands/contract.ts';
import { NODE_EVENTS_READ } from '../events/contract.ts';
import { NODE_TARGET_LOG_READ } from '../logs/contract.ts';
import {
  HOST_APPS_LOG_FOLLOW,
  nodeObservationContract,
} from '../observation/contract.ts';
import { NODE_ROUTE_LOGS_READ } from '../route-logs/contract.ts';
import { NODE_SNAPSHOT_READ } from '../snapshot/contract.ts';
import type { WorktreeObservationService } from '../worktree/observation-service.ts';
import type { createResidentNodeReadProcessor } from './node-read-processor.ts';

/**
 * The caller the declared ingress named, or nothing.
 *
 * Established by the node and attached by the ingress to the request it built, never read from
 * the request body or a header: the body is the consumer's, and a consumer that could name
 * itself could name somebody else.
 */
function callerOf(req: Request | undefined): string | null {
  return serviceCaller({ req })?.caller ?? null;
}

export function residentNodeObservationService(input: {
  processRequest: ReturnType<typeof createResidentNodeReadProcessor>;
  worktree: WorktreeObservationService;
  logs: LogSubscriptions;
  /** The log reader of the node's applications; absent on a node without a profile. */
  logSlice?: Parameters<typeof followHostAppsLog>[0]['logSlice'] | undefined;
}) {
  const { processRequest, worktree } = input;
  return implement(nodeObservationContract, {
    'host-apps-snapshot': ({ input: request, req }) =>
      processRequest(
        callerOf(req),
        {
          schema: 'resident-node-read-request/v1',
          operation: 'host-apps-snapshot',
          ...request,
        },
        'observation',
      ),
    'host-app-failure-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'host-app-failure-read',
        target: request.target,
        after: request.after,
        limit: request.limit,
      }),
    'node-targets-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-targets-read',
        ...(request.lineage ? { lineage: request.lineage } : {}),
      }),
    'node-release-observation-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-release-observation-read',
        after: request.after,
        limit: request.limit,
        ...(request.includeSourceEvidence === undefined
          ? {}
          : { includeSourceEvidence: request.includeSourceEvidence }),
      }),
    'node-plane-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-plane-read',
        ...('knownRevision' in request ? { knownRevision: request.knownRevision } : {}),
      }),
    'node-ports-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-ports-read',
        ...(request.portMapSchema ? { portMapSchema: request.portMapSchema } : {}),
      }),
    'node-routes-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-routes-read',
      }),
    'node-databases-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-databases-read',
      }),
    'node-execution-capability-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-execution-capability-read',
      }),
    [NODE_DEV_STANDS_READ]: ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: NODE_DEV_STANDS_READ,
      }),
    [NODE_TRAFFIC_SWITCH_READ]: ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: NODE_TRAFFIC_SWITCH_READ,
      }),
    'node-release-receipt-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-release-receipt-read',
        reference: request.reference,
        maxBytes: request.maxBytes,
        ...(request.relocation ? { relocation: request.relocation } : {}),
      }),
    'node-release-log-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-release-log-read',
        reference: request.reference,
        after: request.after,
        maxBytes: request.maxBytes,
        maxLines: request.maxLines,
        ...(request.relocation ? { relocation: request.relocation } : {}),
      }),
    'node-release-live-log-read': ({ input: request, req }) =>
      processRequest(callerOf(req), {
        schema: 'resident-node-read-request/v1',
        requestId: request.requestId,
        operation: 'node-release-live-log-read',
        reference: request.reference,
        after: request.after,
        maxBytes: request.maxBytes,
        maxLines: request.maxLines,
      }),
    [NODE_SNAPSHOT_READ]: ({ input: request, req }) =>
      processRequest(
        callerOf(req),
        {
          schema: 'resident-node-read-request/v1',
          operation: NODE_SNAPSHOT_READ,
          ...request,
        },
        'observation',
      ),
    [NODE_EVENTS_READ]: ({ input: request, req }) =>
      processRequest(
        callerOf(req),
        {
          schema: 'resident-node-read-request/v1',
          operation: NODE_EVENTS_READ,
          ...request,
        },
        'observation',
      ),
    [NODE_TARGET_LOG_READ]: ({ input: request, req }) =>
      processRequest(
        callerOf(req),
        {
          schema: 'resident-node-read-request/v1',
          operation: NODE_TARGET_LOG_READ,
          ...request,
        },
        'observation',
      ),
    [NODE_ROUTE_LOGS_READ]: ({ input: request, req }) =>
      processRequest(
        callerOf(req),
        {
          schema: 'resident-node-read-request/v1',
          operation: NODE_ROUTE_LOGS_READ,
          ...request,
        },
        'observation',
      ),
    [NODE_RELEASE_HISTORY_READ]: ({ input: request, req }) =>
      processRequest(
        callerOf(req),
        {
          schema: 'resident-node-read-request/v1',
          operation: NODE_RELEASE_HISTORY_READ,
          ...request,
        },
        'observation',
      ),
    [HOST_APPS_LOG_FOLLOW]: ({ input: request, req, signal }) => {
      const caller = callerOf(req);
      const { logSlice } = input;
      if (!caller || !logSlice)
        throw new AppError('LOG_FOLLOW_UNAVAILABLE', {
          message: caller
            ? 'this node serves no application logs'
            : 'the request carries no caller, so its subscriptions cannot be counted',
          status: 503,
        });
      return input.logs.open({
        caller,
        signal,
        follow: (following) =>
          followHostAppsLog({
            logSlice,
            target: request.target,
            lines: request.lines,
            cursor: request.cursor,
            signal: following,
          }),
      });
    },
    /*
     * The caller is refused rather than defaulted when the header is absent:
     * it is absent only when the request did not come through the declared
     * ingress, and a subscription whose holder cannot be named is one the
     * per-caller bound cannot count.
     */
    'worktree-observe': ({ input: request, req, signal }) => {
      const caller = callerOf(req);
      if (!caller)
        throw new Error(
          'worktree-observation-caller-unnamed: the request carries no caller, so the ' +
            'per-caller subscription bound cannot be applied',
        );
      return worktree.observe({
        caller,
        root: request.root,
        witnesses: request.witnesses,
        signal,
      });
    },
  });
}
