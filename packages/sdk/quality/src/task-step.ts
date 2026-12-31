import path from 'node:path';
import { z } from 'zod';
import { type BacklogStage, BacklogStageSchema } from './backlog-reference.ts';
import type { TaskCard } from './task-card-schema.ts';

/** What a step of `devkit task` says of its task: which one, where it lies now and what became of it. */
export const TaskStepOutputSchema = z.strictObject({
  /** The whole path, after the move when it moved. */
  file: z.string(),
  name: z.string(),
  title: z.string(),
  /** The stage before the command; absent for a new task and one that was only read. */
  before: BacklogStageSchema.optional(),
  /** The stage now; absent when the command was refused. */
  after: BacklogStageSchema.optional(),
  /** The items it closed: `a1, a2`. */
  closed: z.string().optional(),
  /** Items still open in the whole task; absent when its words cannot be read. */
  left: z.number().int().nonnegative().optional(),
});
type TaskStepOutput = z.infer<typeof TaskStepOutputSchema>;

/** Without `change` the task was read. A change without `to` has not happened, or not yet. */
export function taskStepOutput(
  card: TaskCard,
  absolute: string,
  change?: {
    readonly from: BacklogStage | null;
    readonly to?: BacklogStage;
    readonly ticked?: readonly string[];
  },
): TaskStepOutput {
  const { title, progress } = card;
  const before = change?.from ?? undefined;
  const after = change === undefined ? (card.stage ?? undefined) : change.to;
  const ticked = change?.ticked ?? [];
  return {
    file: absolute,
    name: path.basename(absolute, '.md'),
    title,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(ticked.length === 0 ? {} : { closed: ticked.join(', ') }),
    ...(progress === null
      ? {}
      : {
          left: [progress.plan, progress.acceptance, progress.other].reduce(
            (open, { done, total }) => open + total - done,
            0,
          ),
        }),
  };
}
