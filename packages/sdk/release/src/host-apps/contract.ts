import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  DeclaredRouteHealthProbeSchema,
  DeclaredRouteSwitchBindingSchema,
} from '../contract/declared-node-route.ts';
import { ManagedApplicationRuntimeProjectionSchema } from '../contract/managed-application-runtime.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { PlacementNotApplicableSchema } from '../contract/placement-applicability.ts';
import { RuntimeRouteSchema } from '../contract/routing.ts';
import {
  DeploymentRepositoryKeySchema,
  ProductionRuntimeTargetSchema,
} from '../contract/runtime-manifest.ts';
import { NodePlaneManifestSchema } from '../node/read/plane-manifest-schema.ts';
import { NodeEngineFreshnessSchema } from '../node/update/engine-freshness.ts';
import { ProductReleaseSchema } from '../product/product-release-contract.ts';
import { HostAppManagementSchema } from './management-contract.ts';
import { HostAppPresentationSchema } from './presentation-contract.ts';
import { HostAppProcessInstanceSchema } from './process-instance.ts';

export const HostAppIdentitySchema = ReleaseObservationIdentitySchema.extend({
  targetId: z.string().regex(/^[a-z0-9-]+$/),
}).strict();

export type HostAppIdentity = z.infer<typeof HostAppIdentitySchema>;

export const HostAppsCatalogSchema = z
  .strictObject({
    schema: z.literal('host-apps-catalog/v1'),
    revision: z.number().int().nonnegative(),
    deployments: z.array(
      z.strictObject({
        identity: ReleaseObservationIdentitySchema,
        /**
         * The repository the deployment's release came out of, as the manifest
         * sealed it. Absent for a row registered before the field existed, so a
         * node keeps reading the catalog it already has.
         */
        repositoryId: DeploymentRepositoryKeySchema.optional(),
        /** The manifest registered at this catalog revision, not an observed process SHA. */
        releaseSha: GitShaSchema.optional(),
        runtimeRoot: z.string().startsWith('/'),
        targets: z.array(ProductionRuntimeTargetSchema),
        routes: z.array(RuntimeRouteSchema).default([]),
        /** The halves of its placement the deployment's manifest declares absent, and why. */
        notApplicable: PlacementNotApplicableSchema.optional(),
        releases: z
          .array(
            z.strictObject({
              releaseSha: GitShaSchema,
              targets: z.array(ProductionRuntimeTargetSchema),
              /**
               * The identity this release was sealed under, written only when
               * it is not the deployment's own — a release from before an
               * identity cutover. Such a release cannot be rolled back to: its
               * root would bring back the process names it was built with.
               */
              identity: ReleaseObservationIdentitySchema.optional(),
            }),
          )
          .default([]),
        ownedSystemdTargets: z
          .array(
            z.strictObject({
              id: z.string().regex(/^[a-z0-9-]+$/),
              unit: z.string().regex(/^[A-Za-z0-9_.@:-]+\.service$/),
            }),
          )
          .default([]),
        registeredAt: UtcInstantSchema,
      }),
    ),
  })
  .superRefine((catalog, context) => {
    for (const [deploymentIndex, deployment] of catalog.deployments.entries()) {
      const targetIds = new Set(deployment.targets.map((target) => target.id));
      const routeIds = new Set<string>();
      for (const [routeIndex, route] of deployment.routes.entries()) {
        if (!targetIds.has(route.targetId)) {
          context.addIssue({
            code: 'custom',
            path: ['deployments', deploymentIndex, 'routes', routeIndex, 'targetId'],
            message: 'catalog route must bind a declared target',
          });
        }
        if (routeIds.has(route.id)) {
          context.addIssue({
            code: 'custom',
            path: ['deployments', deploymentIndex, 'routes', routeIndex, 'id'],
            message: 'catalog route ids must be unique per deployment',
          });
        }
        routeIds.add(route.id);
      }
    }
  });

export type HostAppsCatalog = z.infer<typeof HostAppsCatalogSchema>;

const HostAppStateSchema = z.enum([
  'running',
  'starting',
  'degraded',
  'missing',
  /** The manager holds the process and it does not run: stopped on purpose or on demand. */
  'stopped',
  'failed',
  /**
   * The process keeps failing and its manager keeps restarting it: it has been restarted
   * `CRASH_LOOP_RESTARTS` times or more and is waiting for the next, or its restart delay has
   * reached the ceiling of its backoff. A role in this state is not serving, whatever it did in
   * the moments between two failures. New in `host-apps-snapshot/v3`; a `v2` reader reads it as
   * `failed` (`hostAppsSnapshotV2`).
   */
  'crash-looping',
  /**
   * A scheduled role between its runs: its timer is armed and its last run did not fail. New in
   * `host-apps-snapshot/v3`; a `v2` reader reads it as `running`.
   */
  'scheduled',
  'observer-unknown',
  'retired',
  'unexpected',
]);

const NullableMetricSchema = z.number().nonnegative().nullable();

const NullableExactNumericCounterSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .nullable();

const HostMetricEvidenceSchema = z.strictObject({
  status: z.enum([
    'measured',
    'warming',
    'reset',
    'stale',
    'unavailable',
    'observer-failed',
    'unsupported',
  ]),
  source: z.enum(['systemd-cgroup', 'launchd-ps', 'none']),
  capturedAt: UtcInstantSchema,
  sampleWindowMs: z.number().positive().max(10_000).nullable(),
});

export type HostMetricEvidence = z.infer<typeof HostMetricEvidenceSchema>;

const UnmeasuredMetricEvidence: HostMetricEvidence = {
  status: 'unavailable',
  source: 'none',
  capturedAt: '1970-01-01T00:00:00.000Z',
  sampleWindowMs: null,
};

const HostAppMetricEvidenceSchema = z
  .strictObject({
    cpuUsageNSec: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
    cpuPercent: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
    memoryCurrentBytes: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
    memoryPeakBytes: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
    memoryHighBytes: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
    memoryLimitBytes: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
    tasksCurrent: HostMetricEvidenceSchema.default(UnmeasuredMetricEvidence),
  })
  .default({
    cpuUsageNSec: UnmeasuredMetricEvidence,
    cpuPercent: UnmeasuredMetricEvidence,
    memoryCurrentBytes: UnmeasuredMetricEvidence,
    memoryPeakBytes: UnmeasuredMetricEvidence,
    memoryHighBytes: UnmeasuredMetricEvidence,
    memoryLimitBytes: UnmeasuredMetricEvidence,
    tasksCurrent: UnmeasuredMetricEvidence,
  });

/**
 * A scheduled role's timer and runs, as the row of its service carries them. The last run is what
 * systemd recorded as it ended (`ExecStopPost=`), so it outlives the next run's start.
 */
export const HostAppScheduleSchema = z.strictObject({
  timer: z.string().min(1),
  /** The timer is loaded and active: systemd will start the role at `nextRunAt`. */
  armed: z.boolean(),
  nextRunAt: UtcInstantSchema.nullable(),
  /** A run is going now: started after the last one ended. */
  running: z.boolean(),
  lastRun: z
    .strictObject({
      invocationId: z.string().regex(/^[0-9a-f]{32}$/),
      startedAt: UtcInstantSchema.nullable(),
      finishedAt: UtcInstantSchema,
      durationMs: z.number().int().nonnegative().nullable(),
      /** systemd's `$SERVICE_RESULT`: `success`, `exit-code`, `timeout`, `signal`, … */
      result: z.string().min(1),
      /** `$EXIT_CODE` and `$EXIT_STATUS`: `exited`/`7`, `killed`/`TERM`, … */
      exitCode: z.string(),
      exitStatus: z.string(),
    })
    .nullable(),
});
export type HostAppSchedule = z.infer<typeof HostAppScheduleSchema>;

/**
 * Where the node sends the traffic of a row's routes: through its traffic switch, with the port of
 * the role's two each route is on and whether a target it left still drains; straight to the
 * process; or that it cannot say, and why. New in `host-apps-snapshot/v3`.
 */
const HostAppTrafficSchema = z.discriminatedUnion('via', [
  z.strictObject({
    via: z.literal('switch'),
    routes: z.array(
      z.strictObject({
        route: z.string().min(1),
        service: z.string().min(1),
        /** `canonical`/`standby`: the role's own ports; `foreign`: another address; `absent`: the switch holds no service. */
        slot: z.enum(['canonical', 'standby', 'foreign', 'absent']),
        target: z.string().min(1).nullable(),
        draining: z.boolean(),
      }),
    ),
  }),
  z.strictObject({ via: z.literal('direct') }),
  z.strictObject({
    via: z.literal('unavailable'),
    reason: z.string().min(1),
    detail: z.string().min(1),
  }),
]);

const HostAppDeclaredRouteSchema = z.strictObject({
  routeId: z.string().min(1),
  targetId: z.string().min(1),
  domains: z.array(z.string().min(1)),
  pathPrefix: z.string().min(1),
  upstream: z.string().min(1).nullable(),
  switchBinding: DeclaredRouteSwitchBindingSchema,
});

export const HostAppRowSchema = z.strictObject({
  productRelease: ProductReleaseSchema.optional(),
  identity: HostAppIdentitySchema,
  /** How this process is managed on the node (`release`, `declared`, or `ad-hoc`). New in `host-apps-snapshot/v4`. */
  management: HostAppManagementSchema,
  /**
   * Which repository this process belongs to, carried from the deployment's
   * own manifest rather than from a reader's dictionary.
   *
   * Beside `identity` rather than inside it: the identity is the key rows are
   * matched and de-duplicated on, and it is written into journals that were
   * closed long before this field existed. A key that grows a field is a key
   * that stops matching its own history.
   */
  repositoryId: DeploymentRepositoryKeySchema.optional(),
  /**
   * The face of the deployment by its active release's passport, when the release declares one.
   */
  presentation: HostAppPresentationSchema.optional(),
  selector: z.string().min(1),
  alias: z.string().min(1),
  process: z.string().min(1),
  state: HostAppStateSchema,
  incident: z.string().nullable(),
  releaseSha: GitShaSchema,
  /** Deployment-level logical release selected by the active manifest. */
  activeReleaseSha: GitShaSchema.optional(),
  /** Canonical identity of the logical release plus every exact process binding. */
  activationSet: z
    .strictObject({
      schema: z.literal('activation-set/v1'),
      logicalReleaseSha: GitShaSchema,
      digest: Sha256HexSchema,
    })
    .nullable()
    .optional(),
  /** Exact immutable bytes the target's supervisor is serving. */
  binding: z
    .strictObject({
      status: z.enum(['verified', 'missing', 'drift', 'unknown']),
      releaseSha: GitShaSchema,
      releaseRoot: z.string().startsWith('/'),
      outputs: z.record(z.string().min(1), Sha256HexSchema),
    })
    .nullable()
    .optional(),
  unit: z.string().nullable(),
  instance: HostAppProcessInstanceSchema.optional(),
  pid: NullableMetricSchema,
  uptimeMs: NullableMetricSchema,
  restarts: NullableMetricSchema,
  /**
   * How long systemd waits before it restarts this unit next (`RestartUSecNext`). It grows with
   * each restart of a failing unit, so beside `restarts` it says whether the unit is being retried
   * every few seconds or once a minute. Null where the supervisor has no such delay and in
   * snapshots written before the field.
   */
  nextRestartDelayMs: NullableMetricSchema.optional(),
  /** A scheduled role's timer and runs. New in `host-apps-snapshot/v3`. */
  schedule: HostAppScheduleSchema.optional(),
  /** Where the node sends the row's routes; absent for a row no route serves and where nobody read the switch. */
  traffic: HostAppTrafficSchema.optional(),
  /** Declared catalog routes bound to this target, with live `devkit-switch` binding status. */
  routes: z.array(HostAppDeclaredRouteSchema).optional(),
  /** Declared boot readiness probe (`kind`, `path`, `url`) for this target, when configured. */
  healthProbe: DeclaredRouteHealthProbeSchema.nullable().optional(),
  cpuUsageNSec: NullableExactNumericCounterSchema,
  cpuUsageNSecExact: z
    .string()
    .regex(/^(0|[1-9]\d{0,19})$/)
    .refine((value) => BigInt(value) <= 18_446_744_073_709_551_615n, {
      error: 'CPUUsageNSec exact value exceeds uint64',
    })
    .nullable()
    .default(null),
  cpuPercent: NullableMetricSchema.default(null),
  memoryCurrentBytes: NullableMetricSchema,
  memoryPeakBytes: NullableMetricSchema,
  memoryHighBytes: NullableMetricSchema,
  memoryLimitBytes: NullableMetricSchema,
  tasksCurrent: NullableMetricSchema,
  metricEvidence: HostAppMetricEvidenceSchema,
  /** `static`: files the node serves; unknown legacy contract values read back as `unsupported`. */
  contract: z.enum(['operator-v1', 'static', 'unsupported']).or(
    z
      .string()
      .min(1)
      .transform((): 'unsupported' => 'unsupported'),
  ),
  application: ManagedApplicationRuntimeProjectionSchema.optional(),
});

/**
 * The node's picture of its applications. `v4` adds `management` (`release` | `declared` | `ad-hoc`)
 * to every row so process origin is separate from `identity.environment`; older readers receive `v3`
 * or `v2` (`snapshot-v2.ts`) for one release window.
 */
export const HostAppsSnapshotSchema = z.strictObject({
  schema: z.literal('host-apps-snapshot/v4'),
  /**
   * Who this machine is, read from its own identity file. Additive and
   * nullable so retained snapshots — written before a node knew its own
   * name — still parse without a fabricated value.
   */
  node: z
    .strictObject({
      nodeId: z.string().regex(/^[a-z0-9-]+$/),
      assignedAt: UtcInstantSchema,
    })
    .nullable()
    .default(null),
  /** Declared node plane and its signed-authority freshness are node facts. */
  nodePlane: NodePlaneManifestSchema.nullable().default(null),
  engineFreshness: NodeEngineFreshnessSchema.nullable().default(null),
  catalogRevision: z.number().int().nonnegative(),
  revisionSha256: Sha256HexSchema,
  capturedAt: UtcInstantSchema,
  outcome: z.enum(['ok', 'degraded']),
  rows: z.array(HostAppRowSchema),
  /**
   * What the node owns beside the processes.
   *
   * A retired deployment used to vanish from the snapshot entirely, so an operator
   * could not tell "removed on purpose" from "never existed"; a quarantined
   * port looked exactly like a free one; and a certificate three days from
   * expiry looked exactly like one good for a year. All three were readable
   * through their own registries and through nothing a person runs.
   */
  ownership: z
    .strictObject({
      tombstones: z
        .array(
          z.strictObject({
            identity: ReleaseObservationIdentitySchema,
            reason: z.string().min(1),
            completedAt: UtcInstantSchema.nullable(),
            stoppedAt: z.string().nullable(),
            releasedPorts: z.array(z.number().int().min(1).max(65_535)),
          }),
        )
        .default([]),
      quarantinedPorts: z
        .array(
          z.strictObject({
            port: z.number().int().min(1).max(65_535),
            until: UtcInstantSchema,
          }),
        )
        .default([]),
      certificates: z
        .array(
          z.strictObject({
            identity: ReleaseObservationIdentitySchema,
            routeId: z.string().min(1),
            state: z.string().min(1),
            notAfter: UtcInstantSchema.nullable(),
            daysRemaining: z.number().int().nullable(),
          }),
        )
        .default([]),
    })
    .default({ tombstones: [], quarantinedPorts: [], certificates: [] }),
  errors: z.array(
    z.strictObject({
      deployment: z.string().min(1),
      outcome: z.enum([
        'corrupt-registry',
        'registry-changed',
        'missing-artifact',
        'invalid-artifact',
        'digest-mismatch',
        'oversized',
        'observation-failed',
        'adapter-unavailable',
        'catalog-bypassed',
      ]),
    }),
  ),
});

export type HostAppsSnapshot = z.infer<typeof HostAppsSnapshotSchema>;

export type HostAppRow = z.infer<typeof HostAppRowSchema>;
