import { z } from 'zod';
import { BacklogStageSchema } from './backlog-reference.ts';
import { ParticipantFieldsSchema } from './participant-identity.ts';
import {
  ReleaseRequirementSchema,
  ReleaseRequirementsIssueSchema,
} from './release-requirements.ts';
import { TaskCategorySchema } from './task-category.ts';
import { TaskCheckSchema } from './task-check.ts';
import { TaskFootprintSchema } from './task-footprint.ts';
import { TaskPrioritySchema } from './task-priority.ts';
import { TaskRelationIssueSchema, TaskRelationSchema } from './task-relations.ts';
import { TaskWaitingOnIssueSchema, TaskWaitingOnSchema } from './task-waiting-on.ts';

const TextSchema = z.string().min(1).nullable();
const BoxCountSchema = z.strictObject({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

/**
 * The boxes of a body by the list they stand in. A list belongs to the plan or to the acceptance
 * when its `##` heading is that word of the declared vocabulary; every other box is in `other`, so
 * the three sums hold every box of the body. A box indented under another is a step of it and is
 * not counted. `rollout` counts the ticked boxes that leave something for the rollout to confirm.
 */
export const TaskProgressSchema = z.strictObject({
  plan: BoxCountSchema,
  acceptance: BoxCountSchema,
  other: BoxCountSchema,
  moved: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  rollout: z.number().int().nonnegative(),
});
export type TaskProgress = z.infer<typeof TaskProgressSchema>;

/** A field of the header that could not be read as what it is, or the header itself (`field: null`). */
export const TaskCardErrorSchema = z.strictObject({
  reason: z.enum([
    'header-absent',
    'header-unclosed',
    'header-invalid',
    'field-invalid',
    'text-cut',
  ]),
  field: z.string().nullable(),
  /** One-based, in the task file. */
  line: z.number().int().positive(),
  message: z.string().min(1),
});
export type TaskCardError = z.infer<typeof TaskCardErrorSchema>;

/** A participant with its legacy one-line `who` split into fields; absent fields stay absent. */
export const TaskCardParticipantSchema = ParticipantFieldsSchema.extend({
  who: z.string().optional(),
}).strip();
export type TaskCardParticipant = z.infer<typeof TaskCardParticipantSchema>;

/**
 * One task as every reader of a backlog shows it. A scalar nobody wrote is `null` and a list nobody
 * wrote is empty; a value that was written and cannot be read is named in `errors` or in the issues
 * of its own field, so a damaged task is a card with its damage and never a missing task.
 */
export const TaskCardSchema = z.strictObject({
  /** Its number for good (`document-id-schema.ts`), as it is written; `null` for a task from before it. */
  id: TextSchema,
  /** The file name, by which a task is named within its backlog. */
  name: z.string().min(1),
  /** The path the text was read from, as it was given. */
  file: z.string().min(1),
  /** The stage directory the file stands in; `null` outside of one. */
  stage: BacklogStageSchema.nullable(),
  /** Whom a draft in `outbox/<recipient>/` is for. */
  outboxRecipient: TextSchema,
  /** The header's title, else the first `#` heading, else the file name without `.md`. */
  title: z.string().min(1),
  /** Why the task is there and what is left of it, in plain words. */
  description: TextSchema,
  type: TextSchema,
  /** The stage the header claims; the directory decides. */
  status: TextSchema,
  /** A known older spelling is read as the word it stands for and still named in `categoryError`. */
  category: TaskCategorySchema.nullable(),
  categoryError: TextSchema,
  priority: TaskPrioritySchema.nullable(),
  priorityError: TextSchema,
  pipeline: TextSchema,
  order: z.number().nullable(),
  /** Moments as they are written; `stampInstant` and a date alone are told apart by the reader. */
  created: TextSchema,
  updated: TextSchema,
  completed: TextSchema,
  requestedBy: TextSchema,
  origin: TextSchema,
  owner: TextSchema,
  because: TextSchema,
  effort: TextSchema,
  impact: TextSchema,
  defrost: TextSchema,
  implementationRepository: TextSchema,
  voices: z.array(z.string()),
  tags: z.array(z.string()),
  dependsOn: z.array(z.string()),
  blockedBy: z.array(z.string()),
  relations: z.array(TaskRelationSchema),
  relationIssues: z.array(TaskRelationIssueSchema),
  waitingOn: z.array(TaskWaitingOnSchema),
  waitingOnErrors: z.array(TaskWaitingOnIssueSchema),
  /** The runs whose result the task waits for, each with the items of it that are still open; one that cannot be read is in `errors`. */
  checkedBy: z.array(TaskCheckSchema),
  releaseRequirements: z.array(ReleaseRequirementSchema),
  releaseRequirementIssues: z.array(ReleaseRequirementsIssueSchema),
  footprint: TaskFootprintSchema.nullable(),
  participants: z.array(TaskCardParticipantSchema),
  /** `null` when no vocabulary was given: boxes nobody can place are unknown, not zero. */
  progress: TaskProgressSchema.nullable(),
  /** The whole header as YAML reads it, for the fields a project declares for itself. */
  header: z.record(z.string(), z.unknown()),
  errors: z.array(TaskCardErrorSchema),
});
export type TaskCard = z.infer<typeof TaskCardSchema>;
