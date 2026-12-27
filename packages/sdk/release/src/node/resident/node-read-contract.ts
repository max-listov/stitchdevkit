import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { HostAppsConditionalReadResultSchema } from '../../host-apps/conditional-read.ts';
import { HostAppsSnapshotSchema } from '../../host-apps/contract.ts';
import { HostAppFailureEventSliceSchema } from '../../host-apps/contract-events.ts';
import {
  HOST_APPS_PRESENTATION_ASSET_READ,
  HostAppPresentationAssetReadSchema,
} from '../../host-apps/presentation-contract.ts';
import { CatalogReaderCapabilitySchema } from '../../read-only/catalog-reader-contract.ts';
import { NodeReleaseLiveLogReadResultSchema } from '../../release/live-log-contract.ts';
import {
  NODE_RELEASE_HISTORY_READ,
  NodeReleaseHistoryPageWriterSchema,
} from '../../release-history/contract.ts';
import { NodeExecutionCapabilitySchema } from '../../system/execution-capability.ts';
import {
  NODE_TRAFFIC_SWITCH_READ,
  TrafficSwitchNodeReportSchema,
} from '../../traffic-switch/node-report.ts';
import {
  NODE_DEV_STANDS_READ,
  NodeDevStandsReadResultSchema,
} from '../dev-stands/contract.ts';
import { NODE_EVENTS_READ, NodeEventPageWriterSchema } from '../events/contract.ts';
import { NODE_TARGET_LOG_READ, NodeTargetLogPageWriterSchema } from '../logs/contract.ts';
import {
  NodeReleaseLogReadResultSchema,
  NodeReleaseObservationPageSchema,
  NodeReleaseReceiptReadResultSchema,
} from '../observation/release-contract.ts';
import { NodePortMapSchema } from '../port-map.ts';
import { NodePortMapV1Schema } from '../port-map-v1.ts';
import { NodeDatabasesReadResultSchema } from '../read/databases-read.ts';
import {
  NodePlaneConditionalReadResultSchema,
  NodePlaneReadResultSchema,
} from '../read/plane-read.ts';
import { NodeTargetsReadResultSchema } from '../read/targets-contract.ts';
import { NodeRoutesReadResultSchema } from '../route/routes-read.ts';
import {
  NODE_ROUTE_LOGS_READ,
  NodeRouteLogsPageWriterSchema,
} from '../route-logs/contract.ts';
import { NODE_SNAPSHOT_READ, NodeSnapshotWriterSchema } from '../snapshot/contract.ts';
import {
  HostAppsGzipSnapshotResponseSchema,
  HostAppsSnapshotResponseBaseSchema,
  NodeSnapshotGzipResponseSchema,
  ResponseBaseSchema,
} from './node-read-response-envelope.ts';
import {
  HostAppsSnapshotV2ResponseSchema,
  HostAppsSnapshotV3ResponseSchema,
} from './node-read-snapshot-version.ts';
import { ResidentReadDiagnosticSchema } from './read-diagnostic.ts';

export const MAX_RESIDENT_NODE_READ_REPLAY_BYTES = 8 * 1_048_576;
export const MAX_RESIDENT_NODE_READ_REPLAY_RESPONSES = 128;
export const RESIDENT_NODE_READ_REPLAY_TTL_MS = 30_000;

const HostAppsSnapshotResponseSchema = HostAppsSnapshotResponseBaseSchema.extend({
  result: z.union([HostAppsSnapshotSchema, HostAppsConditionalReadResultSchema]),
});
export type HostAppsSnapshotResponse = z.infer<typeof HostAppsSnapshotResponseSchema>;

export const ResidentNodeReadResponseSchema = z.union([
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('catalog-reader-capability'),
    result: CatalogReaderCapabilitySchema,
  }).strict(),
  HostAppsSnapshotResponseSchema,
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(HOST_APPS_PRESENTATION_ASSET_READ),
    result: HostAppPresentationAssetReadSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-targets-read'),
    result: NodeTargetsReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('host-app-failure-read'),
    result: HostAppFailureEventSliceSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-observation-read'),
    result: NodeReleaseObservationPageSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-plane-read'),
    result: z.union([NodePlaneReadResultSchema, NodePlaneConditionalReadResultSchema]),
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-receipt-read'),
    result: NodeReleaseReceiptReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-log-read'),
    result: NodeReleaseLogReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-live-log-read'),
    result: NodeReleaseLiveLogReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-ports-read'),
    result: z.union([NodePortMapSchema, NodePortMapV1Schema]),
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-routes-read'),
    result: NodeRoutesReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-databases-read'),
    result: NodeDatabasesReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-execution-capability-read'),
    result: NodeExecutionCapabilitySchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_DEV_STANDS_READ),
    result: NodeDevStandsReadResultSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_TRAFFIC_SWITCH_READ),
    result: TrafficSwitchNodeReportSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_SNAPSHOT_READ),
    result: NodeSnapshotWriterSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_EVENTS_READ),
    result: NodeEventPageWriterSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_TARGET_LOG_READ),
    result: NodeTargetLogPageWriterSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_ROUTE_LOGS_READ),
    result: NodeRouteLogsPageWriterSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_RELEASE_HISTORY_READ),
    result: NodeReleaseHistoryPageWriterSchema,
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('refused'),
    reason: z.enum([
      'invalid-request',
      'unsupported-operation',
      'request-id-conflict',
      'request-oversized',
    ]),
  }).strict(),
  ResponseBaseSchema.extend({
    status: z.literal('unavailable'),
    reason: z.enum(['overloaded', 'operation-failed', 'response-oversized']),
  }).strict(),
]);
export type ResidentNodeReadResponse = z.infer<typeof ResidentNodeReadResponseSchema>;

/** What travels: the answers above, a compressed snapshot, and snapshots for `v3`/`v2` readers. */
export const ResidentNodeReadWireResponseSchema = z.union([
  ...ResidentNodeReadResponseSchema.options,
  HostAppsGzipSnapshotResponseSchema,
  HostAppsSnapshotV3ResponseSchema,
  HostAppsSnapshotV2ResponseSchema,
  NodeSnapshotGzipResponseSchema,
]);
export type ResidentNodeReadWireResponse = z.infer<
  typeof ResidentNodeReadWireResponseSchema
>;

export const ResidentNodeReadMetricsSchema = z.strictObject({
  schema: z.literal('resident-node-read-metrics/v1'),
  requests: z.number().int().nonnegative(),
  executions: z.number().int().nonnegative(),
  replayHits: z.number().int().nonnegative(),
  singleflightHits: z.number().int().nonnegative(),
  evictions: z.number().int().nonnegative(),
  overloads: z.number().int().nonnegative(),
  activeRequests: z.number().int().nonnegative().max(8),
  inFlightOperations: z.number().int().nonnegative().max(8),
  retainedResponses: z.number().int().nonnegative(),
  retainedBytes: z.number().int().nonnegative(),
});
export type ResidentNodeReadMetrics = z.infer<typeof ResidentNodeReadMetricsSchema>;

export const ResidentNodeReadAuditRecordSchema = z.strictObject({
  schema: z.literal('resident-node-read-audit/v1'),
  requestId: z.uuid(),
  operation: z.enum([
    'catalog-reader-capability',
    'host-apps-snapshot',
    HOST_APPS_PRESENTATION_ASSET_READ,
    'host-app-failure-read',
    'node-targets-read',
    'node-release-observation-read',
    'node-plane-read',
    'node-release-receipt-read',
    'node-ports-read',
    'node-routes-read',
    'node-databases-read',
    'node-execution-capability-read',
    NODE_DEV_STANDS_READ,
    NODE_TRAFFIC_SWITCH_READ,
    'node-release-log-read',
    'node-release-live-log-read',
    NODE_SNAPSHOT_READ,
    NODE_EVENTS_READ,
    NODE_TARGET_LOG_READ,
    NODE_ROUTE_LOGS_READ,
    NODE_RELEASE_HISTORY_READ,
    'unsupported',
    'invalid',
  ]),
  status: z.enum(['ok', 'refused', 'unavailable', 'replayed']),
  /**
   * Who asked, when the declared ingress named them; `null` when nobody did.
   *
   * Absence rather than an empty name, because they mean different things: a call
   * over the local socket carries no envelope and therefore no name, while a
   * blank would say a name arrived and was empty. Without this the cost of a read
   * could be grouped by operation only, so a handler that is expensive could not
   * be told from a consumer asking too often — two different owners, and neither
   * question answerable. The ingress journal does name the caller, but under its
   * own envelope id: measured on a live node, 37 resident records and 17 ingress
   * records covering the same window shared not one identifier.
   */
  caller: z.string().min(1).max(256).nullable().default(null),
  /** Kernel-verified Unix peer UID (`SO_PEERCRED`) on local socket calls when available. */
  callerUid: z.number().int().nonnegative().nullable().optional(),
  diagnostic: ResidentReadDiagnosticSchema.optional(),
  durationMs: z.number().int().nonnegative(),
  recordedAt: UtcInstantSchema,
});
export type ResidentNodeReadAuditRecord = z.infer<
  typeof ResidentNodeReadAuditRecordSchema
>;
