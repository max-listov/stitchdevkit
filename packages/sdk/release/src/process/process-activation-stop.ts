import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';

const ProcessNameSchema = z.string().min(1);

const ProcessActivationOperationSchema = z.enum([
  'inspect',
  'delete',
  'start-reload',
  'readback',
  'save',
]);
export const ProcessStopEvidenceSchema = z.object({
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
  policy: z.json().optional(),
  instanceDigest: Sha256HexSchema.optional(),
  removed: z.boolean().optional(),
  /**
   * A predecessor replacement's record, which nothing writes any more. It is kept whole, unread,
   * for the reason the release metadata keeps the predecessor's restore reservation: a record this DevKit rewrites
   * still holds it for an older DevKit on the same node that reads it at restore.
   */
  replacement: z.json().optional(),
});
export type ProcessStopEvidence = z.infer<typeof ProcessStopEvidenceSchema>;

export const ProcessPredecessorRetirementSchema = z.object({
  supervisor: z.string().min(1),
  commandCompleted: z.boolean(),
  stops: z.array(ProcessStopEvidenceSchema).min(1).max(256),
});
export type ProcessPredecessorRetirement = z.infer<
  typeof ProcessPredecessorRetirementSchema
>;

export const ProcessActivationProgressSchema = z.object({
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
  predecessorStopTimeouts: z.array(z.json()).max(256).optional(),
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
