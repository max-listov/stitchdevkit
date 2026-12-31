import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import {
  HOST_APPS_PRESENTATION_ASSET_READ,
  HostAppPresentationAssetReadInputSchema,
} from '../../host-apps/presentation-contract.ts';
import {
  isOneReleaseQuestion,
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
  NODE_ROUTE_LOGS_READ,
  NodeRouteLogsReadInputSchema,
} from '../route-logs/contract.ts';
import { NODE_SNAPSHOT_READ, NodeSnapshotReadInputSchema } from '../snapshot/contract.ts';

export const MAX_RESIDENT_NODE_READ_REQUEST_BYTES = 4_096;

const RequestBaseSchema = z.object({
  schema: z.literal('resident-node-read-request/v1'),
  requestId: z.uuid(),
});

/** Absent keeps the full response; null starts an opt-in baseline. */
export const KnownRevisionSchema = Sha256HexSchema.nullable().optional();

export const HostAppsSnapshotReadFields = {
  knownRevision: KnownRevisionSchema,
  acceptGzip: z.literal(true).optional(),
  /**
   * The snapshot version the reader parses. Absent: `host-apps-snapshot/v2`, what readers before
   * 0.310.0 parse (`snapshot-v2.ts`); `v3` omits `management`; `v4` is current.
   */
  snapshotSchema: z.enum(['host-apps-snapshot/v3', 'host-apps-snapshot/v4']).optional(),
};

const NodeSnapshotReadRequestSchema = RequestBaseSchema.extend({
  operation: z.literal(NODE_SNAPSHOT_READ),
  ...NodeSnapshotReadInputSchema.shape,
}).strict();

const NodeEventsReadRequestSchema = RequestBaseSchema.extend({
  operation: z.literal(NODE_EVENTS_READ),
  ...NodeEventsReadInputSchema.shape,
}).strict();

/**
 * How long the node may hold this request before it answers: the long poll of `node-events-read`
 * waits up to `waitMs` for an event, and every other read answers at once. A deadline that does not
 * add it expires under a reader that is working — a local socket read bounded at two seconds met a
 * `followNodeEvents` asking for twenty and answered `timeout` on every page.
 */
export function residentNodeReadHoldMs(request: ResidentNodeReadRequest): number {
  return request.operation === NODE_EVENTS_READ ? request.waitMs : 0;
}

const NodeTargetLogReadRequestSchema = RequestBaseSchema.extend({
  operation: z.literal(NODE_TARGET_LOG_READ),
  ...NodeTargetLogReadInputBaseSchema.shape,
}).strict();

const NodeRouteLogsReadRequestSchema = RequestBaseSchema.extend({
  operation: z.literal(NODE_ROUTE_LOGS_READ),
  ...NodeRouteLogsReadInputSchema.shape,
}).strict();

const NodeReleaseHistoryReadRequestSchema = RequestBaseSchema.extend({
  operation: z.literal(NODE_RELEASE_HISTORY_READ),
  ...NodeReleaseHistoryReadInputSchema.shape,
}).strict();

const ResidentNodeReadRequestUnionSchema = z.discriminatedUnion('operation', [
  RequestBaseSchema.extend({
    operation: z.literal('catalog-reader-capability'),
    candidateSha256: Sha256HexSchema.optional(),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('host-apps-snapshot'),
    ...HostAppsSnapshotReadFields,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal(HOST_APPS_PRESENTATION_ASSET_READ),
    ...HostAppPresentationAssetReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-targets-read'),
    ...NodeTargetsReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('host-app-failure-read'),
    target: z.string().min(1).max(256),
    after: HostAppFailureEventCursorSchema.nullable().default(null),
    limit: z.number().int().min(1).max(1_000).default(100),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-observation-read'),
    after: NodeReleaseObservationCursorSchema.nullable().default(null),
    limit: z.number().int().min(1).max(500).default(100),
    includeSourceEvidence: z.boolean().optional(),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-plane-read'),
    knownRevision: KnownRevisionSchema,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-ports-read'),
    /** The port map version the reader parses; without it the node answers `v1` (`port-map-v1.ts`). */
    portMapSchema: z.literal('node-port-map/v2').optional(),
  }).strict(),
  RequestBaseSchema.extend({ operation: z.literal('node-routes-read') }).strict(),
  RequestBaseSchema.extend({ operation: z.literal('node-databases-read') }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-execution-capability-read'),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal(NODE_DEV_STANDS_READ),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal(NODE_TRAFFIC_SWITCH_READ),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-receipt-read'),
    ...NodeReleaseReceiptReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-log-read'),
    ...NodeReleaseLogReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-live-log-read'),
    ...NodeReleaseLiveLogReadInputSchema.shape,
  }).strict(),
  NodeSnapshotReadRequestSchema,
  NodeEventsReadRequestSchema,
  NodeTargetLogReadRequestSchema,
  NodeRouteLogsReadRequestSchema,
  NodeReleaseHistoryReadRequestSchema,
]);

export const ResidentNodeReadRequestSchema = ResidentNodeReadRequestUnionSchema.refine(
  (request) =>
    request.operation !== NODE_TARGET_LOG_READ ||
    !(request.cursor !== undefined && request.from !== undefined),
  { message: 'cursor and from are mutually exclusive' },
).refine(
  (request) =>
    request.operation !== NODE_RELEASE_HISTORY_READ || isOneReleaseQuestion(request),
  {
    message:
      'cursor and after are mutually exclusive, and so are node, allNodes and copies',
  },
);

export type ResidentNodeReadRequest = z.infer<typeof ResidentNodeReadRequestSchema>;
export type HostAppsSnapshotReadRequest = Extract<
  ResidentNodeReadRequest,
  { operation: 'host-apps-snapshot' }
>;
export type NodeSnapshotReadRequest = Extract<
  ResidentNodeReadRequest,
  { operation: typeof NODE_SNAPSHOT_READ }
>;

const KNOWN_RESIDENT_OPERATIONS = new Set<string>([
  'catalog-reader-capability',
  'host-apps-snapshot',
  HOST_APPS_PRESENTATION_ASSET_READ,
  'node-targets-read',
  'host-app-failure-read',
  'node-release-observation-read',
  'node-plane-read',
  'node-ports-read',
  'node-routes-read',
  'node-databases-read',
  'node-execution-capability-read',
  NODE_DEV_STANDS_READ,
  NODE_TRAFFIC_SWITCH_READ,
  'node-release-receipt-read',
  'node-release-log-read',
  'node-release-live-log-read',
  NODE_SNAPSHOT_READ,
  NODE_EVENTS_READ,
  NODE_TARGET_LOG_READ,
  NODE_ROUTE_LOGS_READ,
  NODE_RELEASE_HISTORY_READ,
]);

const TOLERANT_OPERATION_KNOWN_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [NODE_SNAPSHOT_READ, new Set(Object.keys(NodeSnapshotReadRequestSchema.shape))],
  [NODE_EVENTS_READ, new Set(Object.keys(NodeEventsReadRequestSchema.shape))],
  [NODE_TARGET_LOG_READ, new Set(Object.keys(NodeTargetLogReadRequestSchema.shape))],
  [NODE_ROUTE_LOGS_READ, new Set(Object.keys(NodeRouteLogsReadRequestSchema.shape))],
  [
    NODE_RELEASE_HISTORY_READ,
    new Set(Object.keys(NodeReleaseHistoryReadRequestSchema.shape)),
  ],
]);

const EnvelopeProbeSchema = z.object({
  schema: z.literal('resident-node-read-request/v1'),
  requestId: z.uuid(),
  operation: z.string().min(1).max(128),
});

type ParsedResidentNodeReadEnvelope =
  | {
      status: 'ok';
      request: ResidentNodeReadRequest;
      ignoredFields: string[];
    }
  | {
      status: 'unsupported-operation';
      requestId: string;
      operation: string;
    }
  | {
      status: 'invalid-request';
      requestId: string;
    };

const FALLBACK_REQUEST_ID = '00000000-0000-4000-8000-000000000000';
const zUuid = z.uuid();

/**
 * Classifies an incoming resident read request:
 * - unknown `operation` names return `unsupported-operation` instead of `invalid-request`;
 * - the new contract operations (`node-snapshot-read`, `node-events-read`, `node-target-log-read`,
 *   `node-route-logs-read`, `node-release-history-read`) tolerate unknown future fields and report them in `ignoredFields`;
 * - legacy operations keep strict unknown-field refusal (`invalid-request`).
 */
export function parseResidentNodeReadEnvelope(
  raw: unknown,
): ParsedResidentNodeReadEnvelope {
  const probe = EnvelopeProbeSchema.safeParse(raw);
  if (!probe.success) {
    const requestId =
      typeof raw === 'object' &&
      raw !== null &&
      'requestId' in raw &&
      zUuid.safeParse(String(raw.requestId)).success
        ? String(raw.requestId)
        : FALLBACK_REQUEST_ID;
    return { status: 'invalid-request', requestId };
  }
  const { requestId, operation } = probe.data;
  if (!KNOWN_RESIDENT_OPERATIONS.has(operation)) {
    return { status: 'unsupported-operation', requestId, operation };
  }
  const allowedKeys = TOLERANT_OPERATION_KNOWN_KEYS.get(operation);
  const rawRecord = z.record(z.string(), z.unknown()).safeParse(raw);
  if (allowedKeys !== undefined && rawRecord.success) {
    const stripped: Record<string, unknown> = {};
    const ignoredFields: string[] = [];
    for (const [key, value] of Object.entries(rawRecord.data)) {
      if (allowedKeys.has(key)) {
        stripped[key] = value;
      } else {
        ignoredFields.push(key);
      }
    }
    ignoredFields.sort();
    const parsed = ResidentNodeReadRequestSchema.safeParse(stripped);
    if (!parsed.success) {
      return { status: 'invalid-request', requestId };
    }
    return { status: 'ok', request: parsed.data, ignoredFields };
  }
  const parsed = ResidentNodeReadRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return { status: 'invalid-request', requestId };
  }
  return { status: 'ok', request: parsed.data, ignoredFields: [] };
}
