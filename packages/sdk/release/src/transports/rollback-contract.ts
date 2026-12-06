import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/index.ts';
import { ReleaseActorSchema } from '../../../src/release-actor.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';

export const RollbackRequestSchema = z.strictObject({
  sha: GitShaSchema,
  previousSha: GitShaSchema,
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  actor: ReleaseActorSchema.optional(),
});
export type RollbackRequest = z.infer<typeof RollbackRequestSchema>;

export const RollbackNodeAnswerSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('recorded'), attemptId: z.uuid() }),
  z.strictObject({ status: z.literal('already-recorded'), attemptId: z.uuid() }),
  z.strictObject({ status: z.literal('refused'), detail: z.string().min(1) }),
]);
export type RollbackNodeAnswer = z.infer<typeof RollbackNodeAnswerSchema>;

export const RollbackStageSchema = z.strictObject({
  request: RollbackRequestSchema,
  previousAttemptId: z.uuid().nullable(),
  startedAt: UtcInstantSchema,
});
export type RollbackStage = z.infer<typeof RollbackStageSchema>;

export const RollbackExitSchema = z.coerce.number().int().min(0).max(255);
export const ROLLBACK_STAGE_FILE = 'rollback-stage.json';
export const ROLLBACK_ANSWER_FILE = 'rollback-answer.json';
