import { z } from 'zod';

/*
 * How urgent a task is, in the one vocabulary the fleet reads.
 *
 * Three spellings stood side by side — `high`, `P1`, `P2` — and a reader that
 * sorts a board by priority cannot guess which of them means what: `P2` is
 * «second» in one repository and «normal» in the next. A consumer that met an
 * unknown word treated the task as ordinary, so the author learned about the
 * spelling only by noticing that the task never rose.
 *
 * Shape alone, with no Node module, so a board built for the browser validates
 * with the same schema the backlog check refuses by.
 */
export const TaskPrioritySchema = z.enum(['high', 'normal', 'low']);
export const TASK_PRIORITIES = TaskPrioritySchema.options;
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

/**
 * The spellings that have a known meaning in this vocabulary, and nothing else.
 *
 * `P1` was the top of every ladder it appeared on, `P2` the ordinary work below
 * it and `P3` the work that can wait. Anything else — `urgent`, `medium`, a
 * number — is not guessed: the replacement would be this package's opinion of
 * somebody's scale.
 */
export const TASK_PRIORITY_REPLACEMENTS: Readonly<Record<string, TaskPriority>> = {
  P1: 'high',
  P2: 'normal',
  P3: 'low',
};
