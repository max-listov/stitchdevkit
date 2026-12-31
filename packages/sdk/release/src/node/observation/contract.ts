import {
  createContractFactory,
  type EndpointDef,
  type ScopedContractDef,
} from 'stitchkit/contract';
import { z } from 'zod';
import {
  HostAppsLogCursorSchema,
  HostAppsLogSliceSchema,
} from '../../host-apps/contract-events.ts';
import {
  LOG_FOLLOW_HEARTBEAT_MS,
  LOG_FOLLOW_LIFETIME_MS,
  LOG_FOLLOW_MAX_FRAME_BYTES,
} from '../../log-follow/policy.ts';
import {
  NODE_RELEASE_HISTORY_READ,
  NodeReleaseHistoryReadInputSchema,
} from '../../release-history/contract.ts';
import { NODE_TRAFFIC_SWITCH_READ } from '../../traffic-switch/node-report.ts';
import { NODE_DEV_STANDS_READ } from '../dev-stands/contract.ts';
import { NODE_EVENTS_READ, NodeEventsReadInputSchema } from '../events/contract.ts';
import {
  NODE_TARGET_LOG_READ,
  NodeTargetLogReadInputBaseSchema,
} from '../logs/contract.ts';
import { NodeTargetsReadInputSchema } from '../read/identity-lineage-contract.ts';
import {
  HostAppFailureEventCursorSchema,
  NodeReleaseObservationCursorSchema,
} from '../read/read-cursors.ts';
import {
  NodeReleaseLiveLogReadInputSchema,
  NodeReleaseLogReadInputSchema,
  NodeReleaseReceiptReadInputSchema,
} from '../read/read-inputs.ts';
import {
  type ResidentNodeReadWireResponse,
  ResidentNodeReadWireResponseSchema,
} from '../resident/node-read-contract.ts';
import {
  HostAppsSnapshotReadFields,
  KnownRevisionSchema,
} from '../resident/node-read-request.ts';
import {
  NODE_ROUTE_LOGS_READ,
  NodeRouteLogsReadInputSchema,
} from '../route-logs/contract.ts';
import { NODE_SNAPSHOT_READ, NodeSnapshotReadInputSchema } from '../snapshot/contract.ts';
import { WorktreeFrameSchema } from '../worktree/observer.ts';
import {
  NODE_OBSERVATION_MAX_REQUEST_BYTES,
  NODE_OBSERVATION_TIMEOUT_MS,
  WORKTREE_OBSERVATION_HEARTBEAT_MS,
  WORKTREE_OBSERVATION_LIFETIME_MS,
  WORKTREE_OBSERVATION_MAX_FRAME_BYTES,
} from './policy.ts';

// A named response boundary keeps SDK declarations finite without losing the wire DTO.
const ResponseSchema: z.ZodType<ResidentNodeReadWireResponse> =
  ResidentNodeReadWireResponseSchema;

const RequestIdentitySchema = z.strictObject({ requestId: z.uuid() });
const NodePortsReadInputSchema = RequestIdentitySchema.extend({
  portMapSchema: z.literal('node-port-map/v2').optional(),
}).strict();
const NodeTargetsReadRequestSchema = RequestIdentitySchema.extend(
  NodeTargetsReadInputSchema.shape,
).strict();
const HostAppFailureReadInputSchema = RequestIdentitySchema.extend({
  target: z.string().min(1).max(256),
  after: HostAppFailureEventCursorSchema.nullable(),
  limit: z.number().int().min(1).max(1_000),
}).strict();
const NodeReleaseObservationReadInputSchema = RequestIdentitySchema.extend({
  after: NodeReleaseObservationCursorSchema.nullable(),
  limit: z.number().int().min(1).max(500),
  includeSourceEvidence: z.boolean().optional(),
}).strict();
/** null asks for the first full conditional answer; absent is the unconditional mode. */
const ConditionalReadInputSchema = RequestIdentitySchema.extend({
  knownRevision: KnownRevisionSchema,
}).strict();
const HostAppsSnapshotInputSchema = RequestIdentitySchema.extend(
  HostAppsSnapshotReadFields,
).strict();
/*
 * The receipt and log inputs are the exporter's own, extended with the request
 * identity the transport correlates on. Restating their fields here would be a
 * second declaration of one shape: the bound on a log slice is the exporter's
 * to set, and a contract that repeated it would be right until the day it was
 * not, in a place nothing compares the two.
 */
const NodeReleaseReceiptReadRequestSchema = RequestIdentitySchema.extend(
  NodeReleaseReceiptReadInputSchema.shape,
).strict();
const NodeReleaseLogReadRequestSchema = RequestIdentitySchema.extend(
  NodeReleaseLogReadInputSchema.shape,
).strict();
const NodeReleaseLiveLogReadRequestSchema = RequestIdentitySchema.extend(
  NodeReleaseLiveLogReadInputSchema.shape,
).strict();
/*
 * The five node-contract reads tolerate unknown future fields at the transport edge so the
 * processor can strip and echo them back in `ignoredFields` without breaking forward evolution.
 */
const NodeSnapshotReadWireInputSchema = z.looseObject({
  requestId: z.uuid(),
  ...NodeSnapshotReadInputSchema.shape,
});
const NodeEventsReadWireInputSchema = z.looseObject({
  requestId: z.uuid(),
  ...NodeEventsReadInputSchema.shape,
});
const NodeTargetLogReadWireInputSchema = z.looseObject({
  requestId: z.uuid(),
  ...NodeTargetLogReadInputBaseSchema.shape,
});
const NodeRouteLogsReadWireInputSchema = z.looseObject({
  requestId: z.uuid(),
  ...NodeRouteLogsReadInputSchema.shape,
});
const NodeReleaseHistoryReadWireInputSchema = z.looseObject({
  requestId: z.uuid(),
  ...NodeReleaseHistoryReadInputSchema.shape,
});

/**
 * What a subscriber names, and what it deliberately cannot.
 *
 * The root is an absolute path, which is the one raw directive in this contract —
 * and it is bounded on the node rather than here: the profile declares which
 * roots this machine will observe, and a root outside them is refused by name.
 * Without that declaration a caller could have asked a production node to watch
 * `/`, which is a path a consumer has no business choosing.
 *
 * `witnesses` are relative paths the subscriber wants fingerprinted inside the
 * frame — its own notion of what matters in a tree, rather than this package
 * carrying one. That is why there is no field named after anybody's directory
 * layout: the consumer that wants to know when its own queue of documents moved
 * names that directory, and a second consumer names something else.
 */
const WorktreeObserveInputSchema = z.strictObject({
  requestId: z.uuid(),
  root: z.string().startsWith('/').max(4_096),
  witnesses: z.array(z.string().min(1).max(512)).max(16).default([]),
});

/** One log to be told of: an application by its selector, and where the reader stopped. */
const HostAppsLogFollowInputSchema = z.strictObject({
  requestId: z.uuid(),
  target: z.string().min(1).max(384),
  /** Lines in one frame; the first frame of a reading without a cursor has the newest of them. */
  lines: z.number().int().min(1).max(1_000).default(200),
  cursor: HostAppsLogCursorSchema.optional(),
});
export const HOST_APPS_LOG_FOLLOW = 'host-apps-log-follow';

type NodeObservationScope = 'node-observation';
const { defineContract } = createContractFactory<NodeObservationScope>().configure({
  toolExposure: { default: ['HTTP'] },
});

type ReadEndpoint<Input extends z.ZodType> = EndpointDef & {
  method: 'POST';
  effect: 'read';
  input: Input;
  output: typeof ResponseSchema;
};
type ObservationEndpoints = {
  'host-apps-snapshot': ReadEndpoint<typeof HostAppsSnapshotInputSchema>;
  'host-app-failure-read': ReadEndpoint<typeof HostAppFailureReadInputSchema>;
  'node-targets-read': ReadEndpoint<typeof NodeTargetsReadRequestSchema>;
  'node-release-observation-read': ReadEndpoint<
    typeof NodeReleaseObservationReadInputSchema
  >;
  'node-plane-read': ReadEndpoint<typeof ConditionalReadInputSchema>;
  'node-release-receipt-read': ReadEndpoint<typeof NodeReleaseReceiptReadRequestSchema>;
  'node-ports-read': ReadEndpoint<typeof NodePortsReadInputSchema>;
  'node-routes-read': ReadEndpoint<typeof RequestIdentitySchema>;
  'node-databases-read': ReadEndpoint<typeof RequestIdentitySchema>;
  'node-execution-capability-read': ReadEndpoint<typeof RequestIdentitySchema>;
  [NODE_DEV_STANDS_READ]: ReadEndpoint<typeof RequestIdentitySchema>;
  [NODE_TRAFFIC_SWITCH_READ]: ReadEndpoint<typeof RequestIdentitySchema>;
  'node-release-log-read': ReadEndpoint<typeof NodeReleaseLogReadRequestSchema>;
  'node-release-live-log-read': ReadEndpoint<typeof NodeReleaseLiveLogReadRequestSchema>;
  [NODE_SNAPSHOT_READ]: ReadEndpoint<typeof NodeSnapshotReadWireInputSchema>;
  [NODE_EVENTS_READ]: ReadEndpoint<typeof NodeEventsReadWireInputSchema>;
  [NODE_TARGET_LOG_READ]: ReadEndpoint<typeof NodeTargetLogReadWireInputSchema>;
  [NODE_ROUTE_LOGS_READ]: ReadEndpoint<typeof NodeRouteLogsReadWireInputSchema>;
  [NODE_RELEASE_HISTORY_READ]: ReadEndpoint<typeof NodeReleaseHistoryReadWireInputSchema>;
  [HOST_APPS_LOG_FOLLOW]: EndpointDef & {
    method: 'POST';
    effect: 'read';
    input: typeof HostAppsLogFollowInputSchema;
    stream: {
      item: typeof HostAppsLogSliceSchema;
      format: 'sse';
      lifetimeMs: number;
      heartbeatMs: number;
      maxFrameBytes: number;
    };
  };
  'worktree-observe': EndpointDef & {
    method: 'POST';
    effect: 'read';
    input: typeof WorktreeObserveInputSchema;
    stream: {
      item: typeof WorktreeFrameSchema;
      format: 'sse';
      lifetimeMs: number;
      heartbeatMs: number;
      maxFrameBytes: number;
    };
  };
};

export const nodeObservationContract: ScopedContractDef<
  ObservationEndpoints,
  NodeObservationScope
> = defineContract(
  { prefix: '/v1/node-observation', scope: 'node-observation' },
  {
    'host-apps-snapshot': {
      method: 'POST',
      effect: 'read',
      path: '/host-apps-snapshot',
      desc: 'Read the owner host applications snapshot',
      input: HostAppsSnapshotInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'host-app-failure-read': {
      method: 'POST',
      effect: 'read',
      path: '/host-app-failure-read',
      desc: 'Read a bounded page of owner host application failures',
      input: HostAppFailureReadInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-targets-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-targets-read',
      desc: 'Read the owner node target inventory',
      input: NodeTargetsReadRequestSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-release-observation-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-release-observation-read',
      desc: 'Read a bounded page of owner release observations',
      input: NodeReleaseObservationReadInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-plane-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-plane-read',
      desc: 'Read the owner node plane manifest, installed surface and exports',
      input: ConditionalReadInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-release-receipt-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-release-receipt-read',
      desc: 'Read a verified owner release receipt by reference',
      input: NodeReleaseReceiptReadRequestSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-ports-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-ports-read',
      desc: 'Read the owner node port reservations and what is free',
      input: NodePortsReadInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-routes-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-routes-read',
      desc: 'Read the owner node route registry',
      input: RequestIdentitySchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-databases-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-databases-read',
      desc: 'Read the owner node database inventory',
      input: RequestIdentitySchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-execution-capability-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-execution-capability-read',
      desc: 'Read what the owner node can do as a host, before any project asks',
      input: RequestIdentitySchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_DEV_STANDS_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-dev-stands-read',
      desc: 'Read the owner node dev stand states, pins, reclaimable bytes and roles',
      input: RequestIdentitySchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_TRAFFIC_SWITCH_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-traffic-switch-read',
      desc: 'Read the owner node traffic switch: its installation, service, answer and every route through it',
      input: RequestIdentitySchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'worktree-observe': {
      method: 'POST',
      effect: 'read',
      path: '/worktree-observe',
      desc: 'Subscribe to one worktree on this node and receive a frame per change',
      input: WorktreeObserveInputSchema,
      stream: {
        item: WorktreeFrameSchema,
        format: 'sse',
        lifetimeMs: WORKTREE_OBSERVATION_LIFETIME_MS,
        heartbeatMs: WORKTREE_OBSERVATION_HEARTBEAT_MS,
        maxFrameBytes: WORKTREE_OBSERVATION_MAX_FRAME_BYTES,
      },
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [HOST_APPS_LOG_FOLLOW]: {
      method: 'POST',
      effect: 'read',
      path: '/host-apps-log-follow',
      desc: 'Subscribe to the log of one managed application: a slice when it writes, nothing while it is quiet',
      input: HostAppsLogFollowInputSchema,
      stream: {
        item: HostAppsLogSliceSchema,
        format: 'sse',
        lifetimeMs: LOG_FOLLOW_LIFETIME_MS,
        heartbeatMs: LOG_FOLLOW_HEARTBEAT_MS,
        maxFrameBytes: LOG_FOLLOW_MAX_FRAME_BYTES,
      },
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-release-log-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-release-log-read',
      desc: 'Read a bounded slice of an owner release log by reference',
      input: NodeReleaseLogReadRequestSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    'node-release-live-log-read': {
      method: 'POST',
      effect: 'read',
      path: '/node-release-live-log-read',
      desc: 'Read a bounded slice of a live owner release attempt log by reference',
      input: NodeReleaseLiveLogReadRequestSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_SNAPSHOT_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-snapshot-read',
      desc: 'Read the unified multi-section node observation snapshot with section-level revisions and fault isolation',
      input: NodeSnapshotReadWireInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_EVENTS_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-events-read',
      desc: 'Read or long-poll the node-wide event stream by stateless cursor',
      input: NodeEventsReadWireInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_TARGET_LOG_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-target-log-read',
      desc: 'Read declared target journald logs by stateless cursor',
      input: NodeTargetLogReadWireInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_ROUTE_LOGS_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-route-logs-read',
      desc: 'Read bounded L7 HTTP request logs and sliding latency/status aggregates from the traffic switch and project nginx access logs',
      input: NodeRouteLogsReadWireInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
    [NODE_RELEASE_HISTORY_READ]: {
      method: 'POST',
      effect: 'read',
      path: '/node-release-history-read',
      desc: 'Read the releases this machine made, deployments and publications: a page of the list, or what changed since a mark',
      input: NodeReleaseHistoryReadWireInputSchema,
      output: ResponseSchema,
      maxJsonBodyBytes: NODE_OBSERVATION_MAX_REQUEST_BYTES,
      timeout: NODE_OBSERVATION_TIMEOUT_MS,
    },
  },
);
