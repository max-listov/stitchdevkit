import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

export const ManagedLogLifecycleSchema = z.strictObject({
  schema: z.literal('managed-log-lifecycle/v1'),
  authority: z.literal('systemd-journal-namespace'),
  maxUseBytes: z
    .number()
    .int()
    .min(16 * 1_048_576)
    .max(16 * 1_073_741_824),
  maxRetentionSec: z
    .number()
    .int()
    .min(3_600)
    .max(365 * 24 * 3_600),
  retainedGenerations: z.number().int().min(2).max(128),
  compression: z.boolean(),
});

export type ManagedLogLifecycle = z.infer<typeof ManagedLogLifecycleSchema>;

export const DEFAULT_MANAGED_LOG_LIFECYCLE: ManagedLogLifecycle = {
  schema: 'managed-log-lifecycle/v1',
  authority: 'systemd-journal-namespace',
  maxUseBytes: 256 * 1_048_576,
  maxRetentionSec: 14 * 24 * 3_600,
  retainedGenerations: 8,
  compression: true,
};

export const ManagedLogLifecycleEvidenceSchema = z.strictObject({
  schema: z.literal('managed-log-lifecycle-evidence/v1'),
  status: z.enum(['ready', 'missing', 'conflicting', 'unsupported', 'degraded']),
  authority: z.literal('systemd-journal-namespace'),
  namespace: z.string().regex(/^devkit-[a-f0-9]{24}$/),
  policySha256: Sha256HexSchema,
  desired: ManagedLogLifecycleSchema,
  effective: ManagedLogLifecycleSchema.nullable(),
  reason: z
    .enum([
      'not-installed',
      'policy-mismatch',
      'authority-unavailable',
      'capacity-insufficient',
      'source-mismatch',
    ])
    .nullable(),
});

export type ManagedLogLifecycleEvidence = z.infer<
  typeof ManagedLogLifecycleEvidenceSchema
>;
