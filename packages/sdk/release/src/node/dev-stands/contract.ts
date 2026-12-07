import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { validateRecoverablePath } from './recoverable-path-validation.ts';

export const NODE_DEV_STANDS_READ = 'node-dev-stands-read';
export const NODE_DEV_STANDS_POLICY_FILE = 'dev-stands.json';

export const DevStandIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);

const DevStandStateSchema = z.enum(['hot', 'idle', 'cold', 'pinned', 'unknown']);
export type DevStandState = z.infer<typeof DevStandStateSchema>;

const DevStandRoleDeclarationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('systemd'),
    id: z.string().min(1).max(128),
    unit: z.string().min(1).max(256),
    stopTimeoutMs: z.number().int().min(200).max(120_000).default(15_000),
    startTimeoutMs: z.number().int().min(200).max(120_000).default(30_000),
  }),
  z.strictObject({
    kind: z.literal('pm2'),
    id: z.string().min(1).max(128),
    processName: z.string().min(1).max(256),
    pm2Home: AbsolutePathSchema.optional(),
    pm2Command: AbsolutePathSchema.optional(),
    stopTimeoutMs: z.number().int().min(200).max(120_000).default(15_000),
    startTimeoutMs: z.number().int().min(200).max(120_000).default(30_000),
  }),
  z.strictObject({
    kind: z.literal('pidfile'),
    id: z.string().min(1).max(128),
    pidFile: AbsolutePathSchema,
    startArgv: z.array(z.string().min(1)).min(1).max(32),
    cwd: AbsolutePathSchema.optional(),
    env: z.record(z.string().min(1), z.string()).optional(),
    stopTimeoutMs: z.number().int().min(100).max(120_000).default(15_000),
    startTimeoutMs: z.number().int().min(200).max(120_000).default(30_000),
    forceKillOnTimeout: z.boolean().default(true),
  }),
]);
export type DevStandRoleDeclaration = z.infer<typeof DevStandRoleDeclarationSchema>;

const DevStandWakeDeclarationSchema = z.strictObject({
  lockfile: z.string().min(1).max(256).default('bun.lock'),
  install: z
    .array(z.string().min(1))
    .min(1)
    .max(32)
    .default(['bun', 'install', '--frozen-lockfile']),
  build: z.array(z.string().min(1)).min(1).max(32).optional(),
  requiredDiskBytes: z
    .number()
    .int()
    .nonnegative()
    .default(512 * 1024 * 1024),
  requiredMemoryBytes: z
    .number()
    .int()
    .nonnegative()
    .default(256 * 1024 * 1024),
  commandTimeoutMs: z.number().int().min(1_000).max(1_800_000).default(300_000),
  readinessUrls: z.array(z.url()).max(16).default([]),
  externalUrls: z.array(z.url()).max(16).default([]),
  probeTimeoutMs: z.number().int().min(200).max(120_000).default(15_000),
  probeIntervalMs: z.number().int().min(50).max(5_000).default(150),
});
export type DevStandWakeDeclaration = z.infer<typeof DevStandWakeDeclarationSchema>;

const DevStandActivityDeclarationSchema = z.strictObject({
  idleAfterSeconds: z
    .number()
    .int()
    .min(1)
    .max(30 * 86_400)
    .optional(),
  ignoredPaths: z.array(z.string().min(1).max(256)).max(64).default([]),
});

const NodeDevStandDeclarationSchema = z
  .strictObject({
    id: DevStandIdSchema,
    projectId: z.string().min(1).max(128),
    projectRoot: AbsolutePathSchema,
    permanent: z.boolean().default(false),
    recoverablePaths: z
      .array(z.string().min(1).max(256))
      .max(64)
      .default(['node_modules']),
    roles: z.array(DevStandRoleDeclarationSchema).max(32).default([]),
    wake: DevStandWakeDeclarationSchema.optional(),
    activity: DevStandActivityDeclarationSchema.optional(),
  })
  .superRefine((stand, ctx) => {
    for (const [index, entry] of stand.recoverablePaths.entries()) {
      try {
        validateRecoverablePath(entry);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['recoverablePaths', index],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
export type NodeDevStandDeclaration = z.infer<typeof NodeDevStandDeclarationSchema>;

export const NodeDevStandsPolicySchema = z
  .strictObject({
    schema: z.literal('node-dev-stands-policy/v1'),
    autoPark: z.strictObject({
      enabled: z.boolean().default(false),
      defaultIdleAfterSeconds: z
        .number()
        .int()
        .min(1)
        .max(30 * 86_400)
        .default(3_600),
    }),
    permanentServices: z
      .strictObject({
        projects: z.array(z.string().min(1).max(128)).max(128).default([]),
        units: z.array(z.string().min(1).max(256)).max(128).default([]),
        processes: z.array(z.string().min(1).max(256)).max(128).default([]),
      })
      .optional(),
    stands: z.array(NodeDevStandDeclarationSchema).max(128),
  })
  .refine(
    (policy) =>
      new Set(policy.stands.map((entry) => entry.id)).size === policy.stands.length,
    'dev stand ids must be unique',
  );
export type NodeDevStandsPolicy = z.infer<typeof NodeDevStandsPolicySchema>;

const DevStandPinRecordSchema = z.strictObject({
  until: UtcInstantSchema,
  reason: z.string().min(1).max(512),
  setBy: z.string().min(1).max(256),
  setAt: UtcInstantSchema,
});

export const DevStandParkRecordSchema = z.strictObject({
  at: UtcInstantSchema,
  dfBeforeFreeBytes: z.number().int().nonnegative(),
  dfAfterFreeBytes: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative(),
  removedDirectoryBytes: z.number().int().nonnegative(),
});
export type DevStandParkRecord = z.infer<typeof DevStandParkRecordSchema>;

export const DevStandWakeRecordSchema = z.strictObject({
  at: UtcInstantSchema,
  verifiedUrls: z.array(z.string().min(1)).max(32),
});

export const DevStandStoredStateSchema = z.strictObject({
  state: DevStandStateSchema,
  since: UtcInstantSchema,
  pin: DevStandPinRecordSchema.nullable(),
  extendedUntil: UtcInstantSchema.nullable(),
  lastPark: DevStandParkRecordSchema.nullable(),
  lastWake: DevStandWakeRecordSchema.nullable(),
});
export type DevStandStoredState = z.infer<typeof DevStandStoredStateSchema>;

export const NodeDevStandsStateSchema = z.strictObject({
  schema: z.literal('node-dev-stands-state/v1'),
  stands: z.record(DevStandIdSchema, DevStandStoredStateSchema),
});
export type NodeDevStandsState = z.infer<typeof NodeDevStandsStateSchema>;

const DevStandRoleObservationSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.enum(['systemd', 'pm2', 'pidfile']),
  status: z.enum(['running', 'stopped', 'unknown']),
  pid: z.number().int().positive().nullable(),
  unit: z.string().min(1).nullable(),
  processName: z.string().min(1).nullable(),
});
export type DevStandRoleObservation = z.infer<typeof DevStandRoleObservationSchema>;

const DevStandActivityObservationSchema = z.strictObject({
  status: z.enum(['measured', 'unavailable']),
  lastSourceChangeAt: UtcInstantSchema.nullable(),
  sourceFileCount: z.number().int().nonnegative().nullable(),
  activeRuns: z.number().int().nonnegative().nullable(),
  reason: z.string().min(1).nullable(),
});
export type DevStandActivityObservation = z.infer<
  typeof DevStandActivityObservationSchema
>;

const DevStandStatusViewSchema = z.strictObject({
  id: DevStandIdSchema,
  projectId: z.string().min(1).max(128),
  state: DevStandStateSchema,
  since: UtcInstantSchema,
  permanent: z.boolean(),
  pin: DevStandPinRecordSchema.nullable(),
  reclaimableBytes: z.number().int().nonnegative().nullable(),
  lastFreedBytes: z.number().int().nonnegative().nullable(),
  lastPark: DevStandParkRecordSchema.nullable(),
  lastWake: DevStandWakeRecordSchema.nullable(),
  roles: z.array(DevStandRoleObservationSchema),
  activity: DevStandActivityObservationSchema,
});
export type DevStandStatusView = z.infer<typeof DevStandStatusViewSchema>;

export const NodeDevStandsReadResultSchema = z.strictObject({
  schema: z.literal('node-dev-stands-read/v1'),
  policyConfigured: z.boolean(),
  autoParkEnabled: z.boolean(),
  observedAt: UtcInstantSchema,
  stands: z.array(DevStandStatusViewSchema),
});
export type NodeDevStandsReadResult = z.infer<typeof NodeDevStandsReadResultSchema>;

export const DevStandPinInputSchema = z.strictObject({
  standId: DevStandIdSchema,
  until: UtcInstantSchema,
  reason: z.string().trim().min(1).max(512),
});

export const DevStandUnpinInputSchema = z.strictObject({
  standId: DevStandIdSchema,
});

export const DevStandPinGrantsSchema = z.strictObject({
  schema: z.literal('dev-stand-pin-grants/v1'),
  targets: z.array(DevStandIdSchema),
});

export const DevStandPinOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('pinned'),
    standId: DevStandIdSchema,
    pin: DevStandPinRecordSchema,
  }),
  z.strictObject({
    status: z.literal('unpinned'),
    standId: DevStandIdSchema,
  }),
  z.strictObject({
    status: z.enum(['not-found', 'invalid', 'unavailable']),
    standId: DevStandIdSchema,
    reason: z.string().min(1).max(512),
  }),
]);
export type DevStandPinOutcome = z.infer<typeof DevStandPinOutcomeSchema>;

export const DevStandParkOutcomeSchema = z.strictObject({
  schema: z.literal('dev-stand-park-outcome/v1'),
  standId: DevStandIdSchema,
  state: z.literal('cold'),
  since: UtcInstantSchema,
  removedPaths: z.array(z.string()),
  park: DevStandParkRecordSchema,
});
export type DevStandParkOutcome = z.infer<typeof DevStandParkOutcomeSchema>;

export const DevStandWakeOutcomeSchema = z.strictObject({
  schema: z.literal('dev-stand-wake-outcome/v1'),
  standId: DevStandIdSchema,
  state: z.literal('hot'),
  since: UtcInstantSchema,
  wake: DevStandWakeRecordSchema,
});
export type DevStandWakeOutcome = z.infer<typeof DevStandWakeOutcomeSchema>;

/** Resolved wake declaration with defaults applied when the stand omits optional wake settings. */
export function resolveWakeDeclaration(
  stand: NodeDevStandDeclaration,
): DevStandWakeDeclaration {
  return stand.wake ?? DevStandWakeDeclarationSchema.parse({});
}
