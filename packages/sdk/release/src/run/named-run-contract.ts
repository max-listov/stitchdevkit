import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ProjectIdSchema } from '../contract/observation.ts';

export const NamedRunIdSchema = z.uuid();

export const NodeNamedRunSchema = z.strictObject({
  id: NamedRunIdSchema,
  parentId: NamedRunIdSchema.nullable(),
  label: z.string().min(1).max(200),
  projectId: ProjectIdSchema.max(200).nullable(),
  startedAt: UtcInstantSchema,
  pid: z
    .int()
    .min(1)
    .max(2 ** 31 - 1),
});
export type NodeNamedRun = z.infer<typeof NodeNamedRunSchema>;

export const NamedRunUnavailableReasonSchema = z.enum([
  'unsupported-platform',
  'store-unreadable',
  'record-invalid',
  'process-unavailable',
  'registry-limit',
]);
export type NamedRunUnavailableReason = z.infer<typeof NamedRunUnavailableReasonSchema>;

export const NodeNamedRunSnapshotSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    runs: z.array(NodeNamedRunSchema),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: NamedRunUnavailableReasonSchema,
  }),
]);
export type NodeNamedRunSnapshot = z.infer<typeof NodeNamedRunSnapshotSchema>;
