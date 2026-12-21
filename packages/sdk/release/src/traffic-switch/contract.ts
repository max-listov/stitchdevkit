import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/*
 * The control contract of the node's traffic switch (`traffic-switch/` at the repository root,
 * `docs/architecture/traffic-switch.md`): HTTP with JSON bodies over its unix socket, every path
 * under `/v1`, every answer naming its schema. These schemas are the TypeScript side of the Go
 * types in `traffic-switch/internal/wire/wire.go`; a field added there is added here.
 */

const TRAFFIC_SWITCH_STATUS_SCHEMA = 'traffic-switch-status/v1';
const TRAFFIC_SWITCH_RESULT_SCHEMA = 'traffic-switch-result/v1';
const TRAFFIC_SWITCH_ERROR_SCHEMA = 'traffic-switch-error/v1';
const TRAFFIC_SWITCH_REQUESTS_SCHEMA = 'traffic-switch-requests/v1';
const TRAFFIC_SWITCH_METRICS_SCHEMA = 'traffic-switch-metrics/v1';

/**
 * Pause ceiling of the node's traffic switch (2 minutes, matching `DefaultMaxPause` in
 * `traffic-switch/internal/traffic/normalize.go`). A role declaring a longer `maxPauseMs` is
 * refused before any unit is restarted.
 */
export const TRAFFIC_SWITCH_MAX_PAUSE_MS = 120_000;

/**
 * Default pause budget held when a single-instance role omits `maxPauseMs` (matching
 * `DefaultPauseWait` in `traffic-switch/internal/traffic/normalize.go`).
 */
export const TRAFFIC_SWITCH_DEFAULT_PAUSE_MS = 30_000;

const Milliseconds = z.number().int().nonnegative();
const ServiceNameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u);
const OwnerSegmentSchema = z.string().regex(/^[a-z0-9-]+$/u);

/** Deployment ownership metadata stored beside a service in `devkit-switch`. */
export const TrafficSwitchServiceOwnerSchema = z.strictObject({
  projectId: OwnerSegmentSchema,
  deploymentId: OwnerSegmentSchema,
  environment: OwnerSegmentSchema,
});
export type TrafficSwitchServiceOwner = z.infer<typeof TrafficSwitchServiceOwnerSchema>;

/*
 * In a request, a field left out takes the switch's default (the Go side owns the defaults:
 * `traffic-switch/internal/traffic/normalize.go`); a result always carries every field.
 */
const TrafficSwitchHealthCheckSchema = z.strictObject({
  path: z.string().startsWith('/').optional(),
  timeoutMs: Milliseconds.optional(),
  intervalMs: Milliseconds.optional(),
  requestTimeoutMs: Milliseconds.optional(),
});

export const TrafficSwitchDeployRequestSchema = z.strictObject({
  target: z.string().regex(/^[^\s/]+:\d{1,5}$/u),
  hosts: z.array(z.string().min(1)).optional(),
  pathPrefix: z.string().startsWith('/').optional(),
  health: TrafficSwitchHealthCheckSchema.optional(),
  drainTimeoutMs: Milliseconds.optional(),
  /** The connections to the target at once; requests beyond it wait for one. */
  maxConnections: z.number().int().min(1).max(65_535).optional(),
  /** Deployment ownership enforced by `devkit-switch` against cross-project overwrites. */
  owner: TrafficSwitchServiceOwnerSchema.optional(),
});
export type TrafficSwitchDeployRequest = z.infer<typeof TrafficSwitchDeployRequestSchema>;

export const TrafficSwitchPauseRequestSchema = z.strictObject({
  drainTimeoutMs: Milliseconds.optional(),
  waitTimeoutMs: Milliseconds.optional(),
  maxQueued: z.number().int().nonnegative().optional(),
  maxPauseMs: Milliseconds.optional(),
});
export type TrafficSwitchPauseRequest = z.infer<typeof TrafficSwitchPauseRequestSchema>;

export const TrafficSwitchResumeRequestSchema = z.strictObject({
  health: TrafficSwitchHealthCheckSchema.optional(),
});
export type TrafficSwitchResumeRequest = z.infer<typeof TrafficSwitchResumeRequestSchema>;

export const TrafficSwitchRemoveRequestSchema = z.strictObject({
  drainTimeoutMs: Milliseconds.optional(),
});
export type TrafficSwitchRemoveRequest = z.infer<typeof TrafficSwitchRemoveRequestSchema>;

export const TrafficSwitchRenameRequestSchema = z.strictObject({
  to: ServiceNameSchema,
  expectedOwner: TrafficSwitchServiceOwnerSchema.optional(),
});
export type TrafficSwitchRenameRequest = z.infer<typeof TrafficSwitchRenameRequestSchema>;

/** One service of a whole desired state: a deploy without its health check and drain. */
const TrafficSwitchRouteRecordSchema = TrafficSwitchDeployRequestSchema.omit({
  drainTimeoutMs: true,
}).extend({ name: ServiceNameSchema });

/**
 * The whole routing at once: the services listed are routed as listed, every other one is
 * removed and every pause ends. The one change a switch on an unreadable state accepts.
 */
export const TrafficSwitchReplaceRequestSchema = z.strictObject({
  services: z.array(TrafficSwitchRouteRecordSchema),
  drainTimeoutMs: Milliseconds.optional(),
});
export type TrafficSwitchReplaceRequest = z.infer<
  typeof TrafficSwitchReplaceRequestSchema
>;

const TrafficSwitchDrainOutcomeSchema = z.strictObject({
  target: z.string(),
  completed: z.number().int().nonnegative(),
  forced: z.number().int().nonnegative(),
  durationMs: Milliseconds,
});

const result = <Operation extends string>(operation: Operation) => ({
  schema: z.literal(TRAFFIC_SWITCH_RESULT_SCHEMA),
  operation: z.literal(operation),
  service: ServiceNameSchema,
});

export const TrafficSwitchDeployResultSchema = z.strictObject({
  ...result('deploy'),
  target: z.string(),
  previous: z.string().nullable(),
  switched: z.boolean(),
  healthyAfterMs: Milliseconds,
  drain: TrafficSwitchDrainOutcomeSchema.nullable(),
});
export type TrafficSwitchDeployResult = z.infer<typeof TrafficSwitchDeployResultSchema>;

export const TrafficSwitchPauseResultSchema = z.strictObject({
  ...result('pause'),
  drain: TrafficSwitchDrainOutcomeSchema,
});
export type TrafficSwitchPauseResult = z.infer<typeof TrafficSwitchPauseResultSchema>;

export const TrafficSwitchResumeResultSchema = z.strictObject({
  ...result('resume'),
  released: z.number().int().nonnegative(),
  pausedMs: Milliseconds,
});
export type TrafficSwitchResumeResult = z.infer<typeof TrafficSwitchResumeResultSchema>;

export const TrafficSwitchRemoveResultSchema = z.strictObject({
  ...result('remove'),
  drain: TrafficSwitchDrainOutcomeSchema.nullable(),
});
export type TrafficSwitchRemoveResult = z.infer<typeof TrafficSwitchRemoveResultSchema>;

export const TrafficSwitchRenameResultSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_RESULT_SCHEMA),
  operation: z.literal('rename'),
  from: ServiceNameSchema,
  to: ServiceNameSchema,
  owner: TrafficSwitchServiceOwnerSchema.optional(),
});
export type TrafficSwitchRenameResult = z.infer<typeof TrafficSwitchRenameResultSchema>;

export const TrafficSwitchReplaceResultSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_RESULT_SCHEMA),
  operation: z.literal('replace'),
  services: z.array(ServiceNameSchema),
  drains: z.array(TrafficSwitchDrainOutcomeSchema),
});
export type TrafficSwitchReplaceResult = z.infer<typeof TrafficSwitchReplaceResultSchema>;

export const TrafficSwitchHandoverResultSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_RESULT_SCHEMA),
  operation: z.literal('handover'),
  previousPid: z.number().int().positive(),
  pid: z.number().int().positive(),
  version: z.string().min(1),
  previousVersion: z.string().min(1),
});
export type TrafficSwitchHandoverResult = z.infer<
  typeof TrafficSwitchHandoverResultSchema
>;

/**
 * What `devkit-switch check` prints: the binary's version and whether the state the node keeps is
 * readable by it, absent, or recorded as untrustworthy, before it is given the port.
 */
export const TrafficSwitchCheckResultSchema = z.strictObject({
  schema: z.literal('traffic-switch-check/v1'),
  version: z.string().min(1),
  state: z.enum(['readable', 'absent', 'recorded-unreadable']),
  services: z.number().int().nonnegative(),
});

const TrafficSwitchTargetStatusSchema = z.strictObject({
  address: z.string(),
  inflight: z.number().int().nonnegative(),
  webSockets: z.number().int().nonnegative(),
});

const TrafficSwitchServiceStatusSchema = z.strictObject({
  name: ServiceNameSchema,
  hosts: z.array(z.string()),
  pathPrefix: z.string().startsWith('/'),
  maxConnections: z.number().int().nonnegative(),
  state: z.enum(['running', 'paused']),
  pausedAt: UtcInstantSchema.nullable(),
  queued: z.number().int().nonnegative(),
  target: TrafficSwitchTargetStatusSchema,
  draining: z.array(TrafficSwitchTargetStatusSchema),
  counters: z.strictObject({
    requests: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    targetErrors: z.number().int().nonnegative(),
  }),
  lastSwitchAt: UtcInstantSchema.nullable(),
  owner: TrafficSwitchServiceOwnerSchema.optional(),
});

export const TrafficSwitchStatusSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_STATUS_SCHEMA),
  version: z.string().min(1),
  pid: z.number().int().positive(),
  startedAt: UtcInstantSchema,
  /** The address the process serves, as its listening socket names it (`127.0.0.1:8080`). */
  listen: z.string().min(1),
  /** Set while the switch answers every request 503 because its state file could not be trusted. */
  stateUnreadable: z
    .strictObject({
      file: z.string().min(1),
      preservedAs: z.string().min(1).nullable(),
      detail: z.string().min(1),
    })
    .nullable(),
  services: z.array(TrafficSwitchServiceStatusSchema),
});
export type TrafficSwitchStatus = z.infer<typeof TrafficSwitchStatusSchema>;

/** Every refusal code the switch answers with. */
const TrafficSwitchRefusalCodeSchema = z.enum([
  'invalid-request',
  'service-not-found',
  'deploy-in-progress',
  'deploy-cancelled',
  'candidate-unhealthy',
  'route-conflict',
  'owner-conflict',
  'service-not-paused',
  'state-not-persisted',
  'switch-state-unreadable',
  'switch-handing-over',
  'handover-busy',
  'handover-failed',
  'unknown-operation',
  'internal',
]);
export type TrafficSwitchRefusalCode = z.infer<typeof TrafficSwitchRefusalCodeSchema>;

export const TrafficSwitchErrorSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_ERROR_SCHEMA),
  code: TrafficSwitchRefusalCodeSchema,
  message: z.string().min(1),
  action: z.string().min(1),
});
export type TrafficSwitchError = z.infer<typeof TrafficSwitchErrorSchema>;

const TrafficSwitchRequestEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  time: UtcInstantSchema,
  service: z.string().optional(),
  host: z.string(),
  method: z.string().min(1),
  path: z.string().min(1),
  status: z.number().int().min(100).max(599),
  durationMs: z.number().nonnegative(),
  requestId: z.string().optional(),
});

export const TrafficSwitchRequestsResponseSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_REQUESTS_SCHEMA),
  epoch: z.string().min(1),
  earliestSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  gap: z.boolean(),
  truncated: z.boolean(),
  events: z.array(TrafficSwitchRequestEventSchema),
});
export type TrafficSwitchRequestsResponse = z.infer<
  typeof TrafficSwitchRequestsResponseSchema
>;

const TrafficSwitchStatusCountsSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  s2xx: z.number().int().nonnegative(),
  s3xx: z.number().int().nonnegative(),
  s4xx: z.number().int().nonnegative(),
  s5xx: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
});

const TrafficSwitchLatencyQuantilesSchema = z.strictObject({
  p50: z.number().nonnegative().nullable(),
  p75: z.number().nonnegative().nullable(),
  p95: z.number().nonnegative().nullable(),
});

const TrafficSwitchMetricsBucketSchema = z.strictObject({
  start: UtcInstantSchema,
  counts: TrafficSwitchStatusCountsSchema,
  rps: z.number().nonnegative(),
  latencyMs: TrafficSwitchLatencyQuantilesSchema,
});

const TrafficSwitchServiceMetricsSchema = z.strictObject({
  service: z.string().min(1),
  counts: TrafficSwitchStatusCountsSchema,
  rps: z.number().nonnegative(),
  errorRate: z.number().min(0).max(1),
  latencyMs: TrafficSwitchLatencyQuantilesSchema,
});

export const TrafficSwitchMetricsResponseSchema = z.strictObject({
  schema: z.literal(TRAFFIC_SWITCH_METRICS_SCHEMA),
  epoch: z.string().min(1),
  capturedAt: UtcInstantSchema,
  windowSec: z.number().int().positive(),
  summary: z.strictObject({
    counts: TrafficSwitchStatusCountsSchema,
    rps: z.number().nonnegative(),
    errorRate: z.number().min(0).max(1),
    latencyMs: TrafficSwitchLatencyQuantilesSchema,
  }),
  buckets: z.array(TrafficSwitchMetricsBucketSchema),
  services: z.array(TrafficSwitchServiceMetricsSchema),
});
export type TrafficSwitchMetricsResponse = z.infer<
  typeof TrafficSwitchMetricsResponseSchema
>;
