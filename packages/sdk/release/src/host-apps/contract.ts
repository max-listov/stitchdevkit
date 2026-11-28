import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from '../../../src/index.ts';
import { ManagedApplicationRuntimeProjectionSchema } from '../contract/managed-application-runtime.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { PlacementNotApplicableSchema } from '../contract/placement-applicability.ts';
import { RuntimeRouteSchema } from '../contract/routing.ts';
import {
  DeploymentRepositoryKeySchema,
  ProductionRuntimeTargetSchema,
} from '../contract/runtime-manifest.ts';
import { NodePlaneManifestSchema } from '../node/read/plane-manifest.ts';
import { NodeEngineFreshnessSchema } from '../node/update/engine-freshness.ts';
import { ProductReleaseSchema } from '../product/product-release-contract.ts';
import { HostAppsPm2ObservationSummarySchema } from './pm2/observation.ts';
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
  source: z.enum(['systemd-cgroup', 'pm2-process', 'none']),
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

export const HostAppRowSchema = z.strictObject({
  productRelease: ProductReleaseSchema.optional(),
  identity: HostAppIdentitySchema,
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
  /** Supervisor read status and bounded diagnostics, independent of declared binding. */
  observation: HostAppsPm2ObservationSummarySchema.optional(),
  unit: z.string().nullable(),
  instance: HostAppProcessInstanceSchema.optional(),
  pid: NullableMetricSchema,
  uptimeMs: NullableMetricSchema,
  restarts: NullableMetricSchema,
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
  /** `static`: files the node serves; the row says which release the deployment's link names. */
  contract: z.enum(['operator-v1', 'pm2', 'static', 'unsupported']),
  application: ManagedApplicationRuntimeProjectionSchema.optional(),
});

export const HostAppsSnapshotSchema = z.strictObject({
  schema: z.literal('host-apps-snapshot/v2'),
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
