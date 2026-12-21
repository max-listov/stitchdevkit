import { z } from 'zod';
import {
  GitShaSchema,
  OffsetInstantSchema,
  Sha256HexSchema,
} from '../../../src/wire-primitives.ts';

/*
 * Forward-compatible reader schemas for `host-apps-snapshot/v1..v4` and `HostAppRow`.
 *
 * Unlike the strict writer (`HostAppRowSchema` / `HostAppsSnapshotSchema` in `host-apps/contract.ts`),
 * these reader contracts strip unknown future keys (`z.object`), map unrecognized dictionary values
 * to `'unknown'` instead of failing on additive vocabulary, and isolate malformed optional
 * attachments so a single incompatible enrichment never blinds catalog observation.
 *
 * Pure browser-safe module: imports `zod` and `wire-primitives.ts` only.
 */

const SlugSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9-]+$/);

const NonNegativeIntSchema = z.number().int().nonnegative();
const NullableMetricSchema = z.number().nonnegative().nullable();

function tolerantEnum<const Values extends readonly [string, ...string[]]>(
  values: Values,
): z.ZodPipe<z.ZodString, z.ZodTransform<Values[number] | 'unknown', string>> {
  const known = new Map<string, Values[number]>();
  for (const entry of values) known.set(entry, entry);
  return z
    .string()
    .min(1)
    .max(256)
    .transform((raw): Values[number] | 'unknown' => known.get(raw) ?? 'unknown');
}

const CompatibleHostAppIdentityReadSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: SlugSchema,
  deploymentId: SlugSchema,
  environment: SlugSchema,
  targetId: SlugSchema,
});

/** Tolerant reader for a target's declared boot readiness probe. */
export const CompatibleHostAppHealthProbeReadSchema = z.object({
  kind: tolerantEnum(['http', 'application-state', 'process']),
  path: z.string().min(1).nullable(),
  url: z.string().min(1).nullable(),
});
export type CompatibleHostAppHealthProbeRead = z.infer<
  typeof CompatibleHostAppHealthProbeReadSchema
>;

/** Tolerant reader for one declared route's live `devkit-switch` binding state. */
export const CompatibleHostAppSwitchBindingReadSchema = z.object({
  status: tolerantEnum([
    'bound',
    'missing',
    'target-mismatch',
    'host-conflict',
    'switch-absent',
    'not-measured',
  ]),
  service: z.string().min(1).nullable(),
  activeTarget: z.string().min(1).nullable(),
  expectedTarget: z.string().min(1).nullable(),
  hosts: z.array(z.string().min(1)).catch([]),
  conflictService: z.string().min(1).nullable().optional().catch(undefined),
  detail: z.string().min(1).nullable().optional().catch(undefined),
});
export type CompatibleHostAppSwitchBindingRead = z.infer<
  typeof CompatibleHostAppSwitchBindingReadSchema
>;

/** Tolerant reader for one declared catalog route attached to a `HostAppRow`. */
export const CompatibleHostAppDeclaredRouteReadSchema = z.object({
  routeId: z.string().min(1),
  targetId: z.string().min(1),
  domains: z.array(z.string().min(1)),
  pathPrefix: z.string().min(1),
  upstream: z.string().min(1).nullable(),
  switchBinding: CompatibleHostAppSwitchBindingReadSchema,
});
export type CompatibleHostAppDeclaredRouteRead = z.infer<
  typeof CompatibleHostAppDeclaredRouteReadSchema
>;

const CompatibleHostAppPresentationAssetReadSchema = z.union([
  z.object({
    status: z.literal('available').optional(),
    sha256: Sha256HexSchema,
    bytes: NonNegativeIntSchema,
    mediaType: z.string().min(1).max(64),
  }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.string().max(128),
  }),
]);

const CompatibleHostAppPresentationReadSchema = z.object({
  icon: z.string().min(1).max(128).nullable(),
  asset: CompatibleHostAppPresentationAssetReadSchema.nullable().catch(null),
});

const CompatibleHostAppProductReleaseReadSchema = z.object({
  schema: z.string().min(1).max(128).optional(),
  version: z.string().min(1).max(128),
  tag: z.string().min(1).max(256).optional(),
});

const CompatibleHostAppProcessInstanceReadSchema = z.union([
  z.object({
    kind: z.literal('systemd'),
    invocationId: z.string().regex(/^[0-9a-f]{32}$/),
    pid: NonNegativeIntSchema.nullable(),
  }),
  z.object({
    kind: z.string().min(1).max(64),
    scope: z.object({ managerScope: z.string().startsWith('/') }).optional(),
    managerId: NonNegativeIntSchema,
    pid: NonNegativeIntSchema.nullable(),
    startedAt: NonNegativeIntSchema,
    restarts: NonNegativeIntSchema,
  }),
]);

const CompatibleHostAppMetricEvidenceEntryReadSchema = z.object({
  status: tolerantEnum([
    'measured',
    'warming',
    'reset',
    'stale',
    'unavailable',
    'observer-failed',
    'unsupported',
  ]),
  source: tolerantEnum(['systemd-cgroup', 'launchd-ps', 'none']),
  capturedAt: OffsetInstantSchema,
  sampleWindowMs: z.number().positive().nullable(),
});

const CompatibleHostAppMetricEvidenceReadSchema = z.object({
  cpuUsageNSec:
    CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
  cpuPercent: CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
  memoryCurrentBytes:
    CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
  memoryPeakBytes:
    CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
  memoryHighBytes:
    CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
  memoryLimitBytes:
    CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
  tasksCurrent:
    CompatibleHostAppMetricEvidenceEntryReadSchema.optional().catch(undefined),
});

const CompatibleHostAppScheduleReadSchema = z.object({
  timer: z.string().min(1),
  armed: z.boolean(),
  nextRunAt: OffsetInstantSchema.nullable(),
  running: z.boolean(),
  lastRun: z
    .object({
      invocationId: z.string().min(1),
      startedAt: OffsetInstantSchema.nullable(),
      finishedAt: OffsetInstantSchema,
      durationMs: NonNegativeIntSchema.nullable(),
      result: z.string().min(1),
      exitCode: z.string(),
      exitStatus: z.string(),
    })
    .nullable()
    .catch(null),
});

const CompatibleHostAppTrafficReadSchema = z.union([
  z.object({
    via: z.literal('switch'),
    routes: z.array(
      z.object({
        route: z.string().min(1),
        service: z.string().min(1),
        slot: tolerantEnum(['canonical', 'standby', 'foreign', 'absent']),
        target: z.string().min(1).nullable(),
        draining: z.boolean(),
      }),
    ),
  }),
  z.object({ via: z.literal('direct') }),
  z.object({
    via: z.literal('unavailable'),
    reason: z.string().min(1),
    detail: z.string().min(1),
  }),
]);

const CompatibleHostAppApplicationSnapshotReadSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  epoch: z.string().min(1).max(128).optional(),
  revision: NonNegativeIntSchema.optional(),
  lifecycle: tolerantEnum([
    'created',
    'starting',
    'ready',
    'draining',
    'stopping',
    'stopped',
    'failed',
  ]),
  health: tolerantEnum(['unknown', 'healthy', 'degraded', 'unhealthy']),
  ready: z.boolean().nullable().catch(null),
  capturedAt: OffsetInstantSchema.nullable().optional().catch(undefined),
  changedAt: OffsetInstantSchema.nullable().catch(null),
  admission: z
    .object({
      accepting: z.boolean().optional(),
      accepted: NonNegativeIntSchema.optional(),
      completed: NonNegativeIntSchema.optional(),
      pending: NonNegativeIntSchema.nullable().catch(null),
    })
    .nullable()
    .catch(null),
});

const CompatibleHostAppApplicationObservedValueReadSchema = z.union([
  z.object({
    schema: z.string().min(1).max(128).optional(),
    identity: CompatibleHostAppIdentityReadSchema.nullable().optional().catch(null),
    applicationId: z.string().min(1).max(128).nullable().optional().catch(null),
    releaseSha: GitShaSchema.nullable().optional().catch(null),
    declarationSha256: Sha256HexSchema.optional().catch(undefined),
    reportedAt: OffsetInstantSchema,
    snapshot: CompatibleHostAppApplicationSnapshotReadSchema,
  }),
  z.object({
    schema: z.literal('managed-application-runtime-server-state/v1'),
    identity: CompatibleHostAppIdentityReadSchema.nullable().optional().catch(null),
    applicationId: z.string().min(1).max(128).nullable().optional().catch(null),
    releaseSha: GitShaSchema.nullable().optional().catch(null),
    declarationSha256: Sha256HexSchema.optional().catch(undefined),
    reportedAt: OffsetInstantSchema,
    readiness: tolerantEnum(['ready', 'not-ready', 'unknown']),
    lifecycle: z.union([
      z.object({
        status: z.literal('observed'),
        value: z.object({
          state: tolerantEnum([
            'clean',
            'closing-realtime',
            'draining-http',
            'forced',
            'running',
            'stopping-runtime',
          ]),
          acceptedRequests: NonNegativeIntSchema,
          completedRequests: NonNegativeIntSchema,
          pendingRequests: NonNegativeIntSchema,
          pendingWebSockets: NonNegativeIntSchema,
        }),
      }),
      z.object({
        status: z.literal('unknown'),
        reason: tolerantEnum(['not-exported', 'unavailable']),
      }),
    ]),
  }),
]);

const CompatibleHostAppApplicationReadSchema = z.object({
  schema: z.string().min(1).max(128).optional(),
  applicationId: z.string().min(1).max(128),
  runtimeMode: tolerantEnum(['systemd']),
  passportSha256: Sha256HexSchema,
  state: z.union([
    z.object({
      status: z.literal('observed'),
      value: CompatibleHostAppApplicationObservedValueReadSchema,
    }),
    z.object({
      status: z.literal('unknown'),
      reason: tolerantEnum([
        'not-declared',
        'missing',
        'invalid',
        'oversized',
        'identity-mismatch',
        'unavailable',
      ]),
    }),
  ]),
});

const CompatibleHostAppActivationSetReadSchema = z.object({
  schema: z.string().min(1).max(128),
  logicalReleaseSha: GitShaSchema,
  digest: Sha256HexSchema,
});

const CompatibleHostAppBindingReadSchema = z.object({
  status: tolerantEnum(['verified', 'missing', 'drift', 'unknown']),
  releaseSha: GitShaSchema,
  releaseRoot: z.string().min(1),
  outputs: z.record(z.string().min(1), Sha256HexSchema),
});

/**
 * Forward-compatible reader schema for one `HostAppRow` across `host-apps-snapshot/v1`–`v4`.
 *
 * Unknown future keys are stripped, extensible dictionaries widen to `'unknown'`, and malformed
 * optional attachments degrade to `undefined` without rejecting the row.
 */
export const CompatibleHostAppRowReadSchema = z.object({
  productRelease: CompatibleHostAppProductReleaseReadSchema.optional().catch(undefined),
  identity: CompatibleHostAppIdentityReadSchema,
  management: tolerantEnum(['release', 'declared', 'ad-hoc']).optional(),
  repositoryId: z.string().min(1).max(256).optional().catch(undefined),
  presentation: CompatibleHostAppPresentationReadSchema.nullable()
    .optional()
    .catch(undefined),
  selector: z.string().min(1).max(512),
  alias: z.string().min(1).max(256),
  process: z.string().min(1).max(256),
  state: tolerantEnum([
    'running',
    'starting',
    'degraded',
    'missing',
    'stopped',
    'failed',
    'crash-looping',
    'scheduled',
    'observer-unknown',
    'retired',
    'unexpected',
  ]),
  incident: z.string().max(512).nullable(),
  releaseSha: GitShaSchema,
  activeReleaseSha: GitShaSchema.optional().catch(undefined),
  activationSet: CompatibleHostAppActivationSetReadSchema.nullable()
    .optional()
    .catch(undefined),
  binding: CompatibleHostAppBindingReadSchema.nullable().optional().catch(undefined),
  unit: z.string().max(256).nullable(),
  instance: CompatibleHostAppProcessInstanceReadSchema.optional().catch(undefined),
  pid: NullableMetricSchema,
  uptimeMs: NullableMetricSchema,
  restarts: NullableMetricSchema,
  nextRestartDelayMs: NullableMetricSchema.optional().catch(undefined),
  schedule: CompatibleHostAppScheduleReadSchema.optional().catch(undefined),
  traffic: CompatibleHostAppTrafficReadSchema.optional().catch(undefined),
  routes: z.array(CompatibleHostAppDeclaredRouteReadSchema).optional().catch(undefined),
  healthProbe: CompatibleHostAppHealthProbeReadSchema.nullable()
    .optional()
    .catch(undefined),
  cpuUsageNSec: NullableMetricSchema,
  cpuUsageNSecExact: z
    .string()
    .regex(/^(0|[1-9]\d{0,19})$/)
    .nullable()
    .optional()
    .catch(undefined),
  cpuPercent: NullableMetricSchema.optional().catch(undefined),
  memoryCurrentBytes: NullableMetricSchema,
  memoryPeakBytes: NullableMetricSchema,
  memoryHighBytes: NullableMetricSchema,
  memoryLimitBytes: NullableMetricSchema,
  tasksCurrent: NullableMetricSchema,
  metricEvidence: CompatibleHostAppMetricEvidenceReadSchema.optional().catch(undefined),
  contract: tolerantEnum(['operator-v1', 'static', 'unsupported']),
  application: CompatibleHostAppApplicationReadSchema.optional().catch(undefined),
});
export type CompatibleHostAppRowRead = z.infer<typeof CompatibleHostAppRowReadSchema>;

/** Tolerant reader for one per-deployment snapshot error entry. */
export const CompatibleHostAppSnapshotErrorReadSchema = z.object({
  deployment: z.string().min(1).max(256),
  outcome: tolerantEnum([
    'corrupt-registry',
    'registry-changed',
    'catalog-bypassed',
    'missing-artifact',
    'invalid-artifact',
    'digest-mismatch',
    'oversized',
    'observation-failed',
    'adapter-unavailable',
  ]),
});
export type CompatibleHostAppSnapshotErrorRead = z.infer<
  typeof CompatibleHostAppSnapshotErrorReadSchema
>;

/**
 * Forward-compatible reader schema for `host-apps-snapshot/v1`–`v4` with typed tolerant `rows`.
 *
 * `schema` stays an open non-empty string so observers distinguish an unknown future contract
 * version from a malformed snapshot frame.
 */
export const CompatibleHostAppsSnapshotReadSchema = z.object({
  schema: z.string().min(1).max(200),
  node: z
    .object({
      nodeId: z.string().min(1).max(128),
      assignedAt: OffsetInstantSchema,
    })
    .nullable()
    .optional()
    .catch(undefined),
  catalogRevision: NonNegativeIntSchema,
  revisionSha256: Sha256HexSchema,
  capturedAt: OffsetInstantSchema,
  outcome: tolerantEnum(['ok', 'degraded']),
  rows: z.array(CompatibleHostAppRowReadSchema),
  errors: z.array(CompatibleHostAppSnapshotErrorReadSchema),
});
export type CompatibleHostAppsSnapshotRead = z.infer<
  typeof CompatibleHostAppsSnapshotReadSchema
>;
