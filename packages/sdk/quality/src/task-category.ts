import { z } from 'zod';

/** The principal result of a task, independent of its stage, priority and tags. */
export const TaskCategorySchema = z.enum([
  'bug',
  'feature',
  'improvement',
  'research',
  'ops',
]);
export const TASK_CATEGORIES = TaskCategorySchema.options;
export type TaskCategory = z.infer<typeof TaskCategorySchema>;

/** Only a spelling whose meaning is known can be repaired mechanically. */
export const TASK_CATEGORY_REPLACEMENTS: Readonly<Record<string, TaskCategory>> = {
  fix: 'bug',
};
