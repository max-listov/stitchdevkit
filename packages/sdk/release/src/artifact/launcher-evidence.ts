import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from '../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import { LauncherProgressSchema } from './launcher-progress.ts';
import { LauncherRefusalSchema } from './launcher-refusal.ts';

export const LauncherContextSchema = z.strictObject({
  schema: z.literal('release-launcher-context/v1'),
  runtimeRoot: z
    .string()
    .refine(
      (value) =>
        path.isAbsolute(value) && path.normalize(value) === value && value !== '/',
    ),
  lockWaitSeconds: z.number().int().min(1).max(3600),
  /**
   * Who observes this project's releases, fixed when the artifact is built.
   *
   * The guardian is the one process that outlives a runner which never got as
   * far as loading its project: it needs this identity to file that failure
   * where an observer reads, and it must not load the project to learn it.
   * Absent, or null for a project nobody observes, the failure stays in the
   * launcher evidence alone.
   */
  observation: ReleaseObservationIdentitySchema.nullable().optional(),
});

export const LauncherPhaseSchema = z.enum([
  'accepted',
  'starting',
  'lock-file',
  'lock-wait-seconds',
  'lock-wait',
  'engine',
  'finalization',
]);

export const LauncherEvidenceSchema = z.strictObject({
  schema: z.literal('release-launcher-evidence/v1'),
  invocationId: ReleaseInvocationIdSchema,
  sha: GitShaSchema,
  state: z.enum(['accepted', 'launcher-starting', 'terminal']),
  acceptedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  pid: z.number().int().positive().nullable(),
  processIdentity: z.string().max(256).nullable(),
  exitCode: z.number().int().min(0).max(255).nullable(),
  phase: LauncherPhaseSchema,
  diagnosticRef: z.string().regex(/^lla1_[0-9a-f-]{36}$/),
  stderrBytes: z.number().int().nonnegative(),
  stderrComplete: z.boolean(),
  stderrSha256: Sha256HexSchema.nullable(),
  /**
   * The engine's coded refusal, when the runner it launched left one: what a run the engine never
   * admitted was refused for. Absent in evidence written before it existed.
   */
  refusal: LauncherRefusalSchema.nullable().optional(),
});
export type LauncherEvidence = z.infer<typeof LauncherEvidenceSchema>;

export const LauncherObservationSchema = z.strictObject({
  schema: z.literal('release-launcher-observation/v1'),
  launcher: LauncherEvidenceSchema,
  alive: z.boolean(),
  engine: z
    .strictObject({
      state: z.enum(['running', 'verified', 'failed']),
      stage: z
        .string()
        .regex(/^[a-z][a-z0-9-]*$/)
        .max(100),
      /** The engine's own words for a failed attempt, as its attempt record keeps them. */
      failureDetail: z.string().min(1).max(4096).optional(),
      /** When the attempt record says the engine finished, on the node's clock. */
      finishedAt: UtcInstantSchema.optional(),
    })
    .nullable(),
  /**
   * When the node read what it answers, on its own clock: with `engine.finishedAt` it says how long
   * the verdict had been written when the operator got it, with no second machine's clock in it.
   */
  observedAt: UtcInstantSchema.optional(),
  /**
   * Stage log events after the cursor the operator sent; null before the engine
   * admitted the attempt. Absent only from an observer built before progress
   * existed, which an operator still meets when it resumes an older invocation.
   */
  progress: LauncherProgressSchema.nullable().optional(),
});
export type LauncherObservation = z.infer<typeof LauncherObservationSchema>;

export function launcherEvidenceRoot(runtimeRoot: string, invocationId: string): string {
  return path.join(
    runtimeRoot,
    'state/runtime/launchers',
    ReleaseInvocationIdSchema.parse(invocationId),
  );
}
