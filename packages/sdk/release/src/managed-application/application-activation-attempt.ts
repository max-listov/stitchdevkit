import { z } from 'zod';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';

/** The attempt identity is independent of application and supervisor lifecycle evidence. */
export const ReleaseActivationAttemptSchema = z
  .strictObject({
    invocationId: ReleaseInvocationIdSchema.nullable(),
    attemptId: z.uuid(),
    activationId: z.uuid(),
    sha: GitShaSchema,
    purpose: z.enum(['activation', 'rollback', 'recovery']),
  })
  .readonly();
export type ReleaseActivationAttempt = z.infer<typeof ReleaseActivationAttemptSchema>;
