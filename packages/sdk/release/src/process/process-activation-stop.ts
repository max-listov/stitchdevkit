import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { StopExitPolicySchema } from '../contract/stop-exit-policy.ts';
import { Pm2PredecessorReplacementEvidenceSchema } from '../supervisor/pm2-predecessor-replacement-contract.ts';
import { ProcessPredecessorStopTimeoutSchema } from './process-activation-stop-timeout.ts';

const ProcessNameSchema = z.string().min(1);

const ProcessActivationOperationSchema = z.enum([
  'inspect',
  'delete',
  'start-reload',
  'readback',
  'save',
]);
export const ProcessStopEvidenceSchema = z.strictObject({
  name: ProcessNameSchema,
  wave: z.number().int().nonnegative(),
  pid: z.number().int().positive().nullable(),
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema.nullable(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  status: z.enum(['clean', 'already-stopped', 'unverified', 'failed', 'untouched']),
  /** Absent on historical records; null is an unavailable observation, never a measured zero. */
  pmId: z.number().int().nonnegative().nullable().optional(),
  commandIssued: z.boolean().optional(),
  observedStopped: z.boolean().nullable().optional(),
  journalExitCode: z.number().int().nullable().optional(),
  refusal: z.string().min(1).nullable().optional(),
  policy: z
    .strictObject({
      source: z.enum(['generation', 'predecessor-adoption']),
      generationDigest: Sha256HexSchema,
      contract: StopExitPolicySchema,
    })
    .nullable()
    .optional(),
  instanceDigest: Sha256HexSchema.optional(),
  removed: z.boolean().optional(),
  /** A separately admitted disruptive replacement never changes the raw stop verdict to clean. */
  replacement: Pm2PredecessorReplacementEvidenceSchema.optional(),
});
export type ProcessStopEvidence = z.infer<typeof ProcessStopEvidenceSchema>;

export const ProcessPredecessorRetirementSchema = z.strictObject({
  supervisor: z.literal('pm2'),
  commandCompleted: z.boolean(),
  stops: z.array(ProcessStopEvidenceSchema).min(1).max(256),
});
export type ProcessPredecessorRetirement = z.infer<
  typeof ProcessPredecessorRetirementSchema
>;

export const ProcessActivationProgressSchema = z.strictObject({
  predecessorStop: z.enum(['not-attempted', 'attempted']).optional(),
  candidateStart: z.enum(['not-attempted', 'attempted', 'observed', 'unknown']),
  currentSwitch: z.enum(['not-attempted', 'attempted', 'completed', 'unknown']),
  activationCompleted: z.boolean(),
});
export type ProcessActivationProgress = z.infer<typeof ProcessActivationProgressSchema>;

export const ProcessActivationOperationTimingSchema = z.object({
  id: ProcessActivationOperationSchema,
  durationMs: z.number().int().nonnegative(),
  stops: z.array(ProcessStopEvidenceSchema).max(256).optional(),
  /** Read-only admission before lifecycle preparation or any predecessor signal. */
  predecessorStopTimeouts: z
    .array(ProcessPredecessorStopTimeoutSchema)
    .max(256)
    .optional(),
});
export type ProcessActivationOperationTiming = z.infer<
  typeof ProcessActivationOperationTimingSchema
>;

export const ProcessActivationOperationOrder = [
  'inspect',
  'delete',
  'start-reload',
  'readback',
  'save',
];
