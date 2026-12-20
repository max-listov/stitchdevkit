import { z } from 'zod';
import {
  contractBoolean,
  contractInt,
  contractNonEmptyString,
  contractNonNegInt,
  contractNumber,
  contractString,
  contractUtcInstant,
} from '../../contract/node-contract-primitives.ts';
import {
  type ContractShape,
  closedEnum,
  contractArray,
  contractLiteral,
  contractNullable,
  contractObject,
  contractOptional,
  contractPrimitive,
  openEnum,
  type ReaderOf,
  type WriterOf,
} from '../../contract/node-contract-shape.ts';
import { isValidLogSinceQuery } from '../../host-apps/log-query.ts';
import { NodeRouteLogsCursorSchema, ROUTE_LOGS_CURSOR_PATTERN } from './cursor.ts';

export const NODE_ROUTE_LOGS_READ = 'node-route-logs-read';
export const NODE_ROUTE_LOGS_PAGE_SCHEMA_ID = 'node-route-logs-page/v1';
export const MAX_ROUTE_LOGS_LIMIT = 500;
export const DEFAULT_ROUTE_LOGS_LIMIT = 100;
export const MAX_ROUTE_LOGS_BYTES = 524_288;
export const DEFAULT_ROUTE_LOGS_BYTES = 262_144;

const NodeRouteLogsCursorContract = contractPrimitive(NodeRouteLogsCursorSchema, {
  type: 'string',
  pattern: ROUTE_LOGS_CURSOR_PATTERN.source,
});

const NodeRouteLogSourceContract = openEnum(['switch', 'nginx']);
export type NodeRouteLogSource = ReaderOf<typeof NodeRouteLogSourceContract>;
export const NodeRouteLogSourceSchema: z.ZodType<NodeRouteLogSource> =
  NodeRouteLogSourceContract.reader;

export const NodeRouteLogStatusClassSchema = z.enum(['2xx', '3xx', '4xx', '5xx']);
export type NodeRouteLogStatusClass = z.infer<typeof NodeRouteLogStatusClassSchema>;

const NodeRouteLogEventContract = contractObject({
  time: contractUtcInstant(),
  projectId: contractNullable(contractNonEmptyString(128)),
  deploymentId: contractNullable(contractNonEmptyString(128)),
  environment: contractNullable(contractNonEmptyString(64)),
  routeId: contractNullable(contractNonEmptyString(128)),
  service: contractNullable(contractNonEmptyString(128)),
  host: contractString({ max: 256 }),
  method: contractNonEmptyString(16),
  path: contractNonEmptyString(512),
  status: contractInt({ min: 100, max: 599 }),
  durationMs: contractNullable(contractNumber({ min: 0 })),
  source: NodeRouteLogSourceContract,
  requestId: contractOptional(contractNullable(contractNonEmptyString(128))),
});
export type NodeRouteLogEvent = ReaderOf<typeof NodeRouteLogEventContract>;
export type NodeRouteLogEventWriter = WriterOf<typeof NodeRouteLogEventContract>;
export const NodeRouteLogEventSchema: z.ZodType<NodeRouteLogEvent> =
  NodeRouteLogEventContract.reader;

const NodeRouteL7StatusCountsContract = contractObject({
  total: contractNonNegInt(),
  s2xx: contractNonNegInt(),
  s3xx: contractNonNegInt(),
  s4xx: contractNonNegInt(),
  s5xx: contractNonNegInt(),
  other: contractNonNegInt(),
});
export type NodeRouteL7StatusCounts = ReaderOf<typeof NodeRouteL7StatusCountsContract>;
export const NodeRouteL7StatusCountsSchema: z.ZodType<NodeRouteL7StatusCounts> =
  NodeRouteL7StatusCountsContract.reader;

const NodeRouteL7LatencyContract = contractObject({
  p50: contractNullable(contractNumber({ min: 0 })),
  p75: contractNullable(contractNumber({ min: 0 })),
  p95: contractNullable(contractNumber({ min: 0 })),
});
export type NodeRouteL7Latency = ReaderOf<typeof NodeRouteL7LatencyContract>;
export const NodeRouteL7LatencySchema: z.ZodType<NodeRouteL7Latency> =
  NodeRouteL7LatencyContract.reader;

const NodeRouteL7BucketContract = contractObject({
  start: contractUtcInstant(),
  counts: NodeRouteL7StatusCountsContract,
  rps: contractNumber({ min: 0 }),
  latencyMs: NodeRouteL7LatencyContract,
});
export type NodeRouteL7Bucket = ReaderOf<typeof NodeRouteL7BucketContract>;
export const NodeRouteL7BucketSchema: z.ZodType<NodeRouteL7Bucket> =
  NodeRouteL7BucketContract.reader;

const NodeRouteL7RouteMetricsContract = contractObject({
  projectId: contractNullable(contractNonEmptyString(128)),
  deploymentId: contractNullable(contractNonEmptyString(128)),
  routeId: contractNullable(contractNonEmptyString(128)),
  service: contractNullable(contractNonEmptyString(128)),
  host: contractNullable(contractNonEmptyString(256)),
  counts: NodeRouteL7StatusCountsContract,
  rps: contractNumber({ min: 0 }),
  errorRate: contractNumber({ min: 0, max: 1 }),
  latencyMs: NodeRouteL7LatencyContract,
});
export type NodeRouteL7RouteMetrics = ReaderOf<typeof NodeRouteL7RouteMetricsContract>;
export const NodeRouteL7RouteMetricsSchema: z.ZodType<NodeRouteL7RouteMetrics> =
  NodeRouteL7RouteMetricsContract.reader;

export const NodeRouteL7MetricsContractDef = contractObject({
  windowSec: contractNonNegInt(),
  capturedAt: contractUtcInstant(),
  source: openEnum(['switch', 'nginx', 'mixed', 'none']),
  summary: contractObject({
    counts: NodeRouteL7StatusCountsContract,
    rps: contractNumber({ min: 0 }),
    errorRate: contractNumber({ min: 0, max: 1 }),
    latencyMs: NodeRouteL7LatencyContract,
  }),
  buckets: contractArray(NodeRouteL7BucketContract),
  routes: contractArray(NodeRouteL7RouteMetricsContract),
});
export type NodeRouteL7Metrics = ReaderOf<typeof NodeRouteL7MetricsContractDef>;
export type NodeRouteL7MetricsWriter = WriterOf<typeof NodeRouteL7MetricsContractDef>;
export const NodeRouteL7MetricsSchema: z.ZodType<NodeRouteL7Metrics> =
  NodeRouteL7MetricsContractDef.reader;

const NodeRouteLogsGapReasonContract = openEnum([
  'switch-restarted',
  'ring-evicted',
  'log-rotated',
  'cursor-invalid',
]);

const NodeRouteLogsGapContractDef = contractObject({
  reason: NodeRouteLogsGapReasonContract,
  detail: contractOptional(contractString({ max: 512 })),
});
export type NodeRouteLogsGap = ReaderOf<typeof NodeRouteLogsGapContractDef>;
export const NodeRouteLogsGapSchema: z.ZodType<NodeRouteLogsGap> =
  NodeRouteLogsGapContractDef.reader;

const NodeRouteLogsPageStatusContract = closedEnum([
  'events',
  'idle',
  'gap',
  'not-configured',
  'unavailable',
]);
export type NodeRouteLogsPageStatus = ReaderOf<typeof NodeRouteLogsPageStatusContract>;
export const NodeRouteLogsPageStatusSchema: z.ZodType<NodeRouteLogsPageStatus> =
  NodeRouteLogsPageStatusContract.reader;

const NodeRouteLogsPageContractDef = contractObject(
  {
    schema: contractLiteral(NODE_ROUTE_LOGS_PAGE_SCHEMA_ID),
    status: NodeRouteLogsPageStatusContract,
    sources: contractArray(NodeRouteLogSourceContract),
    events: contractArray(NodeRouteLogEventContract),
    nextCursor: contractNullable(NodeRouteLogsCursorContract),
    returnedBytes: contractNonNegInt(),
    truncated: contractBoolean(),
    metrics: contractOptional(contractNullable(NodeRouteL7MetricsContractDef)),
    gap: contractOptional(contractNullable(NodeRouteLogsGapContractDef)),
    detail: contractOptional(contractNullable(contractString({ max: 512 }))),
    ignoredFields: contractOptional(contractArray(contractNonEmptyString(128))),
  },
  { title: NODE_ROUTE_LOGS_PAGE_SCHEMA_ID },
);
export type NodeRouteLogsPageWriter = WriterOf<typeof NodeRouteLogsPageContractDef>;
export type NodeRouteLogsPage = ReaderOf<typeof NodeRouteLogsPageContractDef>;
export const NodeRouteLogsPageContract: ContractShape<
  z.ZodType<NodeRouteLogsPageWriter>,
  z.ZodType<NodeRouteLogsPage>
> = NodeRouteLogsPageContractDef;
export const NodeRouteLogsPageWriterSchema: z.ZodType<NodeRouteLogsPageWriter> =
  NodeRouteLogsPageContract.writer;
export const NodeRouteLogsPageSchema: z.ZodType<NodeRouteLogsPage> =
  NodeRouteLogsPageContract.reader;

export const NodeRouteLogsReadInputSchema = z.strictObject({
  project: z.string().min(1).max(128).optional(),
  deployment: z.string().min(1).max(128).optional(),
  routeId: z.string().min(1).max(128).optional(),
  host: z.string().min(1).max(253).optional(),
  method: z.string().min(1).max(16).optional(),
  statusClass: NodeRouteLogStatusClassSchema.optional(),
  pathPrefix: z.string().startsWith('/').max(256).optional(),
  since: z
    .string()
    .min(1)
    .max(128)
    .refine(isValidLogSinceQuery, {
      message:
        'Expected ISO-8601 timestamp with timezone (e.g. 2026-12-19T12:00:00Z) or compact duration (e.g. 15m, 1h, 2d).',
    })
    .optional(),
  source: z.enum(['all', 'switch', 'nginx']).default('all'),
  cursor: NodeRouteLogsCursorSchema.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_ROUTE_LOGS_LIMIT)
    .default(DEFAULT_ROUTE_LOGS_LIMIT),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(MAX_ROUTE_LOGS_BYTES)
    .default(DEFAULT_ROUTE_LOGS_BYTES),
  includeMetrics: z.boolean().default(false),
  windowMinutes: z.number().int().min(1).max(60).default(15),
});
export type NodeRouteLogsReadInput = z.input<typeof NodeRouteLogsReadInputSchema>;
export type NodeRouteLogsReadParsedInput = z.infer<typeof NodeRouteLogsReadInputSchema>;
