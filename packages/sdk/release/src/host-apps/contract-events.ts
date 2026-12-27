import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { HostAppFailureEventCursorSchema } from '../node/read/read-cursors.ts';
import { FAILURE_TEXT_MAX_LENGTH } from '../terminal/failure-text.ts';
import { HostAppIdentitySchema } from './contract.ts';
import { HostAppsLogEntrySchema } from './log-query.ts';

export const HostAppsLogCursorSchema = z.string().regex(/^hal1_[A-Za-z0-9_-]{32,96}$/);

const HostAppsLogOutcomeBaseSchema = z.object({
  schema: z.literal('host-apps-log-slice/v1'),
});

export const HostAppsLogSliceSchema = z.discriminatedUnion('status', [
  HostAppsLogOutcomeBaseSchema.extend({
    status: z.literal('ok'),
    identity: HostAppIdentitySchema,
    target: z.string().min(1).optional(),
    unit: z.string().min(1).nullable().optional(),
    releaseSha: GitShaSchema,
    catalogRevision: z.number().int().nonnegative(),
    lines: z.array(z.string()).max(1_000),
    entries: z.array(HostAppsLogEntrySchema).max(1_000).optional(),
    byteLength: z.number().int().nonnegative().max(1_048_576),
    cursor: HostAppsLogCursorSchema,
  }).strict(),
  HostAppsLogOutcomeBaseSchema.extend({
    status: z.literal('gap'),
    reason: z.enum([
      'identity-changed',
      'source-changed',
      'source-rotated',
      'source-truncated',
      'journal-cursor-lost',
    ]),
  }).strict(),
  HostAppsLogOutcomeBaseSchema.extend({
    status: z.literal('unavailable'),
    reason: z.enum([
      'target-unavailable',
      'ambiguous-target',
      'unsupported-contract',
      'catalog-changed',
      'inventory-unavailable',
      'source-unavailable',
      'cursor-unavailable',
      'invalid-query',
    ]),
  }).strict(),
  HostAppsLogOutcomeBaseSchema.extend({
    status: z.literal('expired'),
  }).strict(),
]);

export type HostAppsLogSlice = z.infer<typeof HostAppsLogSliceSchema>;

export const HostAppFailureEventSchema = z.strictObject({
  schema: z.literal('host-app-failure-event/v1'),
  sequence: z.number().int().positive(),
  eventId: Sha256HexSchema,
  identity: HostAppIdentitySchema,
  releaseSha: GitShaSchema,
  catalogRevision: z.number().int().nonnegative(),
  catalogRevisionSha256: Sha256HexSchema,
  unitBindingSha256: Sha256HexSchema,
  invocationId: z.string().regex(/^[0-9a-f]{32}$/),
  kind: z.enum(['oom-kill', 'terminal-failure', 'new-invocation', 'unverifiable']),
  occurredAt: UtcInstantSchema,
  serviceResult: z.string().min(1).max(128).nullable(),
  exitCode: z.enum(['exited', 'killed', 'dumped']).nullable(),
  exitStatus: z.string().max(128).nullable(),
});

export type HostAppFailureEvent = z.infer<typeof HostAppFailureEventSchema>;

const HostAppFailureEventSliceBaseSchema = z.object({
  schema: z.literal('host-app-failure-event-slice/v1'),
});

export const HostAppFailureEventSliceSchema = z.discriminatedUnion('status', [
  HostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('ok'),
    identity: HostAppIdentitySchema,
    releaseSha: GitShaSchema,
    catalogRevision: z.number().int().nonnegative(),
    catalogRevisionSha256: Sha256HexSchema,
    events: z.array(HostAppFailureEventSchema).max(1_000),
    byteLength: z.number().int().nonnegative().max(1_048_576),
    cursor: HostAppFailureEventCursorSchema,
  }).strict(),
  HostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('gap'),
    reason: z.enum([
      'catalog-lineage-changed',
      'release-lineage-changed',
      'retention-gap',
      'evidence-corrupt',
    ]),
  }).strict(),
  HostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('unavailable'),
    reason: z.enum([
      'target-unavailable',
      'ambiguous-target',
      'unsupported-contract',
      'inventory-unavailable',
      'catalog-changed',
      'cursor-unavailable',
      'evidence-unavailable',
    ]),
  }).strict(),
  HostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('expired'),
  }).strict(),
]);

export type HostAppFailureEventSlice = z.infer<typeof HostAppFailureEventSliceSchema>;

export const HostAppsEventSchema = z.strictObject({
  schema: z.literal('host-apps-event/v1'),
  invocationId: z.uuid(),
  at: UtcInstantSchema,
  phase: z.enum([
    'intent',
    'mutated',
    'readiness',
    'succeeded',
    'failed',
    'refused',
    'cancelled',
  ]),
  action: z.literal('restart'),
  identity: HostAppIdentitySchema,
  catalogRevision: z.number().int().nonnegative(),
  catalogRevisionSha256: Sha256HexSchema,
  inventoryRevisionSha256: Sha256HexSchema,
  outcome: z.string().min(1),
});

export type HostAppsEvent = z.infer<typeof HostAppsEventSchema>;

export const HostAppsPendingRestartsSchema = z.strictObject({
  schema: z.literal('host-apps-pending-restarts/v1'),
  invocationIds: z.array(z.uuid()),
});

export const HostAppsRestartResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('cancelled'),
    effect: z.enum(['not-started', 'unknown']),
    invocationId: z.uuid().optional(),
  }),
  z.strictObject({ status: z.literal('restarted'), invocationId: z.uuid() }),
  z.strictObject({ status: z.literal('not-found') }),
  z.strictObject({ status: z.literal('ambiguous-target') }),
  z.strictObject({ status: z.literal('unsupported-contract') }),
  z.strictObject({ status: z.literal('stale-revision') }),
  z.strictObject({
    status: z.literal('not-ready'),
    invocationId: z.uuid(),
    reason: z.literal('readiness-timeout'),
  }),
  z.strictObject({ status: z.literal('failed'), invocationId: z.uuid() }),
]);

export type HostAppsRestartResult = z.infer<typeof HostAppsRestartResultSchema>;

export const HostAppsReconcileTrafficSwitchSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('undeclared') }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.string().min(1),
    detail: z.string().min(1),
  }),
  z.strictObject({
    status: z.enum(['ok', 'degraded']),
    listen: z.string().min(1),
    migrated: z.array(
      z.strictObject({
        from: z.string().min(1),
        to: z.string().min(1),
      }),
    ),
    restored: z.array(
      z.strictObject({
        service: z.string().min(1),
        route: z.string().min(1),
        target: z.string().min(1),
      }),
    ),
    findings: z.array(
      z.strictObject({
        code: z.string().min(1),
        service: z.string().min(1).nullable(),
        host: z.string().min(1).nullable(),
        detail: z.string().min(1),
      }),
    ),
  }),
]);
export type HostAppsReconcileTrafficSwitch = z.infer<
  typeof HostAppsReconcileTrafficSwitchSchema
>;

export const HostAppsReconcileReceiptSchema = z.strictObject({
  schema: z.literal('host-apps-reconcile-receipt/v1'),
  at: UtcInstantSchema,
  catalogRevision: z.number().int().nonnegative(),
  revisionSha256: Sha256HexSchema,
  outcome: z.enum(['ok', 'degraded']),
  targets: z.array(
    z.strictObject({
      identity: HostAppIdentitySchema,
      status: z.enum([
        'already-running',
        'started',
        'operator-stopped',
        'retired',
        'not-boot-owned',
        'migration-required',
        'unsupported-contract',
        'binding-mismatch',
        'start-failed',
        'readiness-timeout',
        'probe-failed',
        'runtime-registry-corrupt',
        'runtime-registry-changed',
        'runtime-artifact-missing',
        'runtime-artifact-invalid',
        'runtime-artifact-digest-mismatch',
        'runtime-inventory-oversized',
        'active-manifest-missing',
        /*
         * Readiness can end in more than one way, and "the evidence is
         * damaged" is not "the wait ran out". Collapsing them told an
         * operator to wait longer for a file that would never parse.
         */
        'state-unreadable',
        'state-stale',
        'state-identity-mismatch',
        'state-unhealthy',
        'failed',
      ]),
      /** The failure behind `start-failed`, `probe-failed` and `failed`, as one operator line. */
      cause: z.string().max(FAILURE_TEXT_MAX_LENGTH).optional(),
    }),
  ),
  /** Reconciled `catalog.json <-> devkit-switch <-> nginx` state when inspected on this node. */
  trafficSwitch: HostAppsReconcileTrafficSwitchSchema.optional(),
});

export type HostAppsReconcileReceipt = z.infer<typeof HostAppsReconcileReceiptSchema>;
