// Immutable v1 reader contract from the published 0.108.1 application schema.
import { z } from 'zod';

// unused-export: a frozen copy of the published v1 reader
export const ApplicationIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/);
// unused-export: a frozen copy of the published v1 reader
export type ApplicationId = z.infer<typeof ApplicationIdSchema>;

// unused-export: a frozen copy of the published v1 reader
export const ApplicationLifecycleSchema = z.enum([
  'created',
  'starting',
  'ready',
  'draining',
  'stopping',
  'stopped',
  'failed',
]);
// unused-export: a frozen copy of the published v1 reader
export type ApplicationLifecycle = z.infer<typeof ApplicationLifecycleSchema>;

// unused-export: a frozen copy of the published v1 reader
export const ApplicationHealthSchema = z.enum([
  'unknown',
  'healthy',
  'degraded',
  'unhealthy',
]);
// unused-export: a frozen copy of the published v1 reader
export type ApplicationHealth = z.infer<typeof ApplicationHealthSchema>;

// unused-export: a frozen copy of the published v1 reader
export const ManagedResourceStateSchema = z.enum([
  'registered',
  'starting',
  'ready',
  'failed',
  'stopping',
  'stopped',
]);
// unused-export: a frozen copy of the published v1 reader
export type ManagedResourceState = z.infer<typeof ManagedResourceStateSchema>;

const NonNegativeIntegerSchema = z.number().int().nonnegative();

// unused-export: a frozen copy of the published v1 reader
export const ApplicationAdmissionSnapshotSchema = z
  .object({
    accepting: z.boolean(),
    accepted: NonNegativeIntegerSchema,
    completed: NonNegativeIntegerSchema,
    pending: NonNegativeIntegerSchema,
  })
  .readonly();
// unused-export: a frozen copy of the published v1 reader
export type ApplicationAdmissionSnapshot = z.infer<
  typeof ApplicationAdmissionSnapshotSchema
>;

// unused-export: a frozen copy of the published v1 reader
export const ManagedResourceSnapshotSchema = z
  .object({
    id: ApplicationIdSchema,
    required: z.boolean(),
    dependsOn: z.array(ApplicationIdSchema).readonly(),
    state: ManagedResourceStateSchema,
    health: ApplicationHealthSchema,
    ready: z.boolean(),
  })
  .readonly();
// unused-export: a frozen copy of the published v1 reader
export type ManagedResourceSnapshot = z.infer<typeof ManagedResourceSnapshotSchema>;

export const PublishedV1ApplicationSnapshotSchema = z
  .object({
    id: ApplicationIdSchema,
    epoch: z.uuid(),
    revision: NonNegativeIntegerSchema,
    lifecycle: ApplicationLifecycleSchema,
    health: ApplicationHealthSchema,
    ready: z.boolean(),
    capturedAt: z.iso.datetime({ offset: true }),
    changedAt: z.iso.datetime({ offset: true }),
    admission: ApplicationAdmissionSnapshotSchema,
    resources: z.array(ManagedResourceSnapshotSchema).readonly(),
    /**
     * The resources a `restart` is replacing at this instant, in start order.
     * Empty whenever no restart is running.
     *
     * A field rather than a `lifecycle` member, and the reason is mechanical:
     * `acquire()` refuses a lease unless the lifecycle is exactly `ready`, so a
     * `restarting` lifecycle would close admission for the WHOLE graph while one
     * leaf is replaced — contradicting the thing a subtree restart exists to
     * promise. A `ManagedResourceState` member would not work either: the start
     * loop overwrites the record with `starting`, so it would describe only the
     * closing half of the window and vanish for the rest.
     *
     * Without it, a snapshot taken mid-restart is indistinguishable from a
     * resource that failed on its own, and an operator reading a dashboard acts
     * on the wrong one.
     */
    restarting: z.array(z.string()).readonly(),
  })
  .readonly();
