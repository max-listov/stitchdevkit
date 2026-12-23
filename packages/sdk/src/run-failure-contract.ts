import { z } from 'zod';
import { ActorSchema } from './actor.ts';
import { RUN_PROGRESS_KINDS } from './run-progress-kinds.ts';
import { UtcInstantSchema } from './wire-primitives.ts';

/** A failed run that declared no plan: it has an end and an author, and no steps to count. */
export const NodeRunFailureSchema = z.strictObject({
  /** The admission of the run, or its named run on a node without places. */
  id: z.uuid(),
  label: z.string().min(1).max(200),
  kind: z.enum(RUN_PROGRESS_KINDS).nullable(),
  project: z.string().min(1).max(200).nullable(),
  cwd: z.string().min(1).max(4096).nullable(),
  status: z.literal('failed'),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.int().min(0),
  actor: ActorSchema.nullable(),
});
export type NodeRunFailure = z.infer<typeof NodeRunFailureSchema>;
