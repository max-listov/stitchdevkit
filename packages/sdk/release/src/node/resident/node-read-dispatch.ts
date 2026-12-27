import {
  HOST_APPS_PRESENTATION_ASSET_READ,
  type HostAppPresentationAssetRead,
} from '../../host-apps/presentation-contract.ts';
import { validatePendingCatalog } from '../../read-only/catalog-reader-compatibility.ts';
import {
  NODE_RELEASE_HISTORY_READ,
  type NodeReleaseHistoryReadInput,
} from '../../release-history/contract.ts';
import { NODE_TRAFFIC_SWITCH_READ } from '../../traffic-switch/node-report.ts';
import { NODE_DEV_STANDS_READ } from '../dev-stands/contract.ts';
import { NODE_EVENTS_READ, type NodeEventsReadParsedInput } from '../events/contract.ts';
import {
  NODE_TARGET_LOG_READ,
  type NodeTargetLogReadParsedInput,
} from '../logs/contract.ts';
import { portMapForReader } from '../port-map-v1.ts';
import type { NodeTargetsReadInput } from '../read/identity-lineage-contract.ts';
import type {
  NodeReleaseLiveLogReadInput,
  NodeReleaseLogReadInput,
  NodeReleaseReceiptReadInput,
} from '../read/read-inputs.ts';
import {
  NODE_ROUTE_LOGS_READ,
  type NodeRouteLogsReadParsedInput,
} from '../route-logs/contract.ts';
import {
  NODE_SNAPSHOT_READ,
  type NodeSnapshotReadParsedInput,
} from '../snapshot/contract.ts';
import type { ResidentNodeReadRequest } from './node-read-request.ts';

export type ResidentNodeReadHandlers = {
  snapshot: () => Promise<unknown>;
  presentationAsset?: (sha256: string) => Promise<HostAppPresentationAssetRead>;
  failures: (input: {
    target: string;
    after: string | null;
    limit: number;
  }) => Promise<unknown>;
  targets: (input: NodeTargetsReadInput) => Promise<unknown>;
  observations: (input: {
    after: string | null;
    limit: number;
    includeSourceEvidence?: boolean;
  }) => Promise<unknown>;
  plane: () => Promise<unknown>;
  ports: () => Promise<unknown>;
  routes: () => Promise<unknown>;
  databases: () => Promise<unknown>;
  /** Absent where a reader is built for fewer operations; asking it is a failed operation, not a refusal. */
  executionCapability?: () => Promise<unknown>;
  devStands?: () => Promise<unknown>;
  trafficSwitch?: () => Promise<unknown>;
  receipt: (input: NodeReleaseReceiptReadInput) => Promise<unknown>;
  log: (input: NodeReleaseLogReadInput) => Promise<unknown>;
  liveLog?: (input: NodeReleaseLiveLogReadInput) => Promise<unknown>;
  nodeSnapshot?: (input: NodeSnapshotReadParsedInput) => Promise<unknown>;
  nodeEvents?: (
    input: NodeEventsReadParsedInput,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  nodeTargetLog?: (
    input: NodeTargetLogReadParsedInput,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  nodeRouteLogs?: (
    input: NodeRouteLogsReadParsedInput,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  nodeReleaseHistory?: (input: NodeReleaseHistoryReadInput) => Promise<unknown>;
};

export type ResidentNodeReadDispatch = {
  handlers: ResidentNodeReadHandlers;
  catalogFile?: string;
  ready?: () => boolean;
};

export async function dispatchResidentNodeRead(
  request: ResidentNodeReadRequest,
  input: ResidentNodeReadDispatch,
): Promise<unknown> {
  if (request.operation === 'catalog-reader-capability') {
    if (input.ready && !input.ready()) throw new Error('resident-sockets-not-ready');
    if (request.candidateSha256 && !input.catalogFile)
      throw new Error('catalog-reader-unbound');
    return {
      candidateSha256: request.candidateSha256
        ? await validatePendingCatalog(input.catalogFile ?? '', request.candidateSha256)
        : null,
      pid: process.pid,
    };
  }
  if (request.operation === 'host-apps-snapshot') {
    return input.handlers.snapshot();
  }
  if (request.operation === HOST_APPS_PRESENTATION_ASSET_READ) {
    if (!input.handlers.presentationAsset)
      throw new Error('host-apps-presentation-asset-read is not served by this reader');
    return input.handlers.presentationAsset(request.sha256);
  }
  if (request.operation === 'host-app-failure-read') {
    return input.handlers.failures({
      target: request.target,
      after: request.after,
      limit: request.limit,
    });
  }
  if (request.operation === 'node-targets-read') {
    return input.handlers.targets({
      ...(request.lineage ? { lineage: request.lineage } : {}),
    });
  }
  if (request.operation === 'node-plane-read') return input.handlers.plane();
  if (request.operation === 'node-ports-read')
    return portMapForReader(await input.handlers.ports(), request);
  if (request.operation === 'node-routes-read') return input.handlers.routes();
  if (request.operation === 'node-databases-read') return input.handlers.databases();
  if (request.operation === 'node-execution-capability-read') {
    if (!input.handlers.executionCapability)
      throw new Error('node-execution-capability-read is not served by this reader');
    return input.handlers.executionCapability();
  }
  if (request.operation === NODE_DEV_STANDS_READ) {
    if (!input.handlers.devStands)
      throw new Error('node-dev-stands-read is not served by this reader');
    return input.handlers.devStands();
  }
  if (request.operation === NODE_TRAFFIC_SWITCH_READ) {
    if (!input.handlers.trafficSwitch)
      throw new Error('node-traffic-switch-read is not served by this reader');
    return input.handlers.trafficSwitch();
  }
  if (request.operation === 'node-release-receipt-read') {
    return input.handlers.receipt({
      reference: request.reference,
      maxBytes: request.maxBytes,
      ...(request.relocation ? { relocation: request.relocation } : {}),
    });
  }
  if (request.operation === 'node-release-log-read') {
    return input.handlers.log({
      reference: request.reference,
      after: request.after,
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
      ...(request.relocation ? { relocation: request.relocation } : {}),
    });
  }
  if (request.operation === 'node-release-live-log-read') {
    if (!input.handlers.liveLog)
      throw new Error('node-release-live-log-read is not served by this reader');
    return input.handlers.liveLog({
      reference: request.reference,
      after: request.after,
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
    });
  }
  if (request.operation === NODE_SNAPSHOT_READ) {
    if (!input.handlers.nodeSnapshot)
      throw new Error('node-snapshot-read is not served by this reader');
    return input.handlers.nodeSnapshot({
      ...(request.sections ? { sections: request.sections } : {}),
      ...(request.known ? { known: request.known } : {}),
      ...(request.accept ? { accept: request.accept } : {}),
      ...(request.acceptGzip ? { acceptGzip: request.acceptGzip } : {}),
    });
  }
  if (request.operation === NODE_EVENTS_READ) {
    if (!input.handlers.nodeEvents)
      throw new Error('node-events-read is not served by this reader');
    return input.handlers.nodeEvents({
      after: request.after,
      limit: request.limit,
      waitMs: request.waitMs,
      ...(request.sections ? { sections: request.sections } : {}),
    });
  }
  if (request.operation === NODE_TARGET_LOG_READ) {
    if (!input.handlers.nodeTargetLog)
      throw new Error('node-target-log-read is not served by this reader');
    return input.handlers.nodeTargetLog({
      target: request.target,
      ...(request.cursor ? { cursor: request.cursor } : {}),
      ...(request.from ? { from: request.from } : {}),
      ...(request.since ? { since: request.since } : {}),
      ...(request.match ? { match: request.match } : {}),
      direction: request.direction,
      limit: request.limit,
      maxBytes: request.maxBytes,
      waitMs: request.waitMs,
    });
  }
  if (request.operation === NODE_ROUTE_LOGS_READ) {
    if (!input.handlers.nodeRouteLogs)
      throw new Error('node-route-logs-read is not served by this reader');
    return input.handlers.nodeRouteLogs({
      ...(request.project ? { project: request.project } : {}),
      ...(request.deployment ? { deployment: request.deployment } : {}),
      ...(request.routeId ? { routeId: request.routeId } : {}),
      ...(request.host ? { host: request.host } : {}),
      ...(request.method ? { method: request.method } : {}),
      ...(request.statusClass ? { statusClass: request.statusClass } : {}),
      ...(request.pathPrefix ? { pathPrefix: request.pathPrefix } : {}),
      ...(request.since ? { since: request.since } : {}),
      source: request.source,
      ...(request.cursor ? { cursor: request.cursor } : {}),
      limit: request.limit,
      maxBytes: request.maxBytes,
      includeMetrics: request.includeMetrics,
      windowMinutes: request.windowMinutes,
    });
  }
  if (request.operation === NODE_RELEASE_HISTORY_READ) {
    if (!input.handlers.nodeReleaseHistory)
      throw new Error('node-release-history-read is not served by this reader');
    const {
      schema: _schema,
      requestId: _requestId,
      operation: _operation,
      ...question
    } = request;
    return input.handlers.nodeReleaseHistory(question);
  }
  return input.handlers.observations({
    after: request.after,
    limit: request.limit,
    ...(request.includeSourceEvidence === undefined
      ? {}
      : { includeSourceEvidence: request.includeSourceEvidence }),
  });
}
