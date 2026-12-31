import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  type DevStandActivityDeclaration,
  type DevStandWakeDeclaration,
  DevStandWakeDeclarationSchema,
} from '../../dev-stand/lifecycle-contract.ts';
import type { DevStandCheckoutsPolicy } from '../settings/contract.ts';

export const NODE_DEV_STANDS_READ = 'node-dev-stands-read';

export const DevStandIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);

const DevStandStateSchema = z.enum(['hot', 'idle', 'cold', 'pinned', 'unknown']);
export type DevStandState = z.infer<typeof DevStandStateSchema>;

export interface DevStandRoleDeclaration {
  kind: 'systemd';
  id: string;
  unit: string;
  workingDirectory?: string;
  /** How the unit runs Next.js, where its command says so: developing, or serving a finished build. */
  nextMode?: 'dev' | 'build';
  stopTimeoutMs: number;
  startTimeoutMs: number;
}

export interface NodeDevStandDeclaration {
  id: string;
  projectId: string;
  projectRoot: string;
  permanent: boolean;
  recoverablePaths: string[];
  roles: DevStandRoleDeclaration[];
  wake?: DevStandWakeDeclaration;
  activity?: DevStandActivityDeclaration;
}

export interface NodeDevStandsConfig {
  parkingPolicyConfigured: boolean;
  autoPark: {
    enabled: boolean;
    defaultIdleAfterSeconds: number;
  };
  permanentServices: {
    projects: string[];
    units: string[];
  };
  /** The checkouts the node parks as stands without roles; `null` when the policy names none. */
  checkouts: DevStandCheckoutsPolicy | null;
  stands: NodeDevStandDeclaration[];
}

const DevStandPinRecordSchema = z.strictObject({
  until: UtcInstantSchema,
  reason: z.string().min(1).max(512),
  setBy: z.string().min(1).max(256),
  setAt: UtcInstantSchema,
});

const DevStandParkRecordSchema = z.strictObject({
  at: UtcInstantSchema,
  dfBeforeFreeBytes: z.number().int().nonnegative(),
  dfAfterFreeBytes: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative(),
  removedDirectoryBytes: z.number().int().nonnegative(),
});
export type DevStandParkRecord = z.infer<typeof DevStandParkRecordSchema>;

const DevStandWakeRecordSchema = z.strictObject({
  at: UtcInstantSchema,
  verifiedUrls: z.array(z.string().min(1)).max(32),
});

const DevStandStoredStateSchema = z.strictObject({
  state: DevStandStateSchema,
  since: UtcInstantSchema,
  pin: DevStandPinRecordSchema.nullable(),
  extendedUntil: UtcInstantSchema.nullable(),
  lastPark: DevStandParkRecordSchema.nullable(),
  lastWake: DevStandWakeRecordSchema.nullable(),
});
export type DevStandStoredState = z.infer<typeof DevStandStoredStateSchema>;

/** The pin that holds a stand at `nowMs`, or `null`: a pin past its `until` holds nothing. */
export function activePinOf(
  stored: DevStandStoredState | undefined,
  nowMs: number,
): DevStandStoredState['pin'] {
  const pin = stored?.pin ?? null;
  return pin !== null && Date.parse(pin.until) > nowMs ? pin : null;
}

export const NodeDevStandsStateSchema = z.strictObject({
  schema: z.literal('node-dev-stands-state/v1'),
  stands: z.record(DevStandIdSchema, DevStandStoredStateSchema),
});
export type NodeDevStandsState = z.infer<typeof NodeDevStandsStateSchema>;

const DevStandRoleObservationSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.literal('systemd'),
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
  /** When the earliest live run was admitted; null when none runs or one has no recorded start. */
  activeRunsSince: UtcInstantSchema.nullable(),
  reason: z.string().min(1).nullable(),
});
export type DevStandActivityObservation = z.infer<
  typeof DevStandActivityObservationSchema
>;

const DevStandStatusViewSchema = z.strictObject({
  id: DevStandIdSchema,
  projectId: z.string().min(1).max(128),
  projectRoot: AbsolutePathSchema,
  state: DevStandStateSchema,
  since: UtcInstantSchema.nullable(),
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
