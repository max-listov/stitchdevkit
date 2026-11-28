import { z } from 'zod';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';

/*
 * The snapshot protocol v1 between an application and the node. Its fields and enums are written
 * here, and nothing is derived from the application's framework: the application is a separate
 * installation with a StitchKit of its own choosing, and a protocol that followed whichever
 * StitchKit the tool carries would change on the wire with that dependency. The shape is the one
 * the published v1 reader accepts (`release/test/fixtures/application-snapshot-v1.ts`). Only Zod and
 * DevKit's own instant primitive are imported; the primitive is the same ISO instant with an offset.
 */
const ApplicationIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/);
const NonNegativeIntegerSchema = z.number().int().nonnegative();

const ApplicationLifecycleSchema = z.enum([
  'created',
  'starting',
  'ready',
  'draining',
  'stopping',
  'stopped',
  'failed',
]);
const ApplicationHealthSchema = z.enum(['unknown', 'healthy', 'degraded', 'unhealthy']);
const ManagedResourceStateSchema = z.enum([
  'registered',
  'starting',
  'ready',
  'failed',
  'stopping',
  'stopped',
]);

/** The v1 integration projects published primitives; framework additions are not new requirements. */
const AdmissionSchema = z
  .object({
    accepting: z.boolean(),
    accepted: NonNegativeIntegerSchema,
    completed: NonNegativeIntegerSchema,
    pending: NonNegativeIntegerSchema,
  })
  .readonly();
const ResourceSchema = z
  .object({
    id: ApplicationIdSchema,
    required: z.boolean(),
    dependsOn: z.array(ApplicationIdSchema).readonly(),
    state: ManagedResourceStateSchema,
    health: ApplicationHealthSchema,
    ready: z.boolean(),
  })
  .readonly();

export const ApplicationRuntimeSnapshotSchema = z
  .object({
    id: ApplicationIdSchema,
    epoch: z.uuid(),
    revision: NonNegativeIntegerSchema,
    lifecycle: ApplicationLifecycleSchema,
    health: ApplicationHealthSchema,
    ready: z.boolean(),
    capturedAt: OffsetInstantSchema,
    changedAt: OffsetInstantSchema,
    /** The resources a `restart` is replacing at this instant, in start order; empty otherwise. */
    restarting: z.array(z.string()).readonly(),
    admission: AdmissionSchema,
    resources: z.array(ResourceSchema).readonly(),
  })
  .readonly();

export type ApplicationRuntimeSnapshot = z.infer<typeof ApplicationRuntimeSnapshotSchema>;

/** A structural source; no framework constructor or dependency is required by the application. */
export interface RuntimeApplication {
  readonly id: string;
  getSnapshot(): ApplicationRuntimeSnapshot;
  subscribe(listener: (snapshot: ApplicationRuntimeSnapshot) => void): () => void;
}
