import { z } from 'zod';

export const ReleaseTaskSchema = z.strictObject({
  ref: z.string().regex(/^[\w.-]+\.md$/),
  title: z.string().min(1),
  href: z.url({ protocol: /^https?$/ }),
});

/** A created task can also be delivered; uniqueness applies within each list. */
export const ReleaseTasksSchema = z
  .strictObject({
    coverage: z.enum(['complete', 'partial']),
    delivered: z.array(
      ReleaseTaskSchema.extend({ inclusion: z.enum(['completed', 'partial']) }),
    ),
    created: z.array(ReleaseTaskSchema).nullable(),
  })
  .superRefine((record, context) => {
    for (const list of ['delivered', 'created']) {
      const tasks = list === 'delivered' ? record.delivered : (record.created ?? []);
      const seen = new Set<string>();
      for (const [index, task] of tasks.entries()) {
        if (seen.has(task.ref))
          context.addIssue({
            code: 'custom',
            path: [list, index, 'ref'],
            message: 'Duplicate release task reference',
          });
        seen.add(task.ref);
      }
    }
  });
export type ReleaseTasks = z.infer<typeof ReleaseTasksSchema>;

/** No declaration is unknown. An explicit complete empty list is a declared zero. */
export const ChangelogSectionSchema = z.strictObject({
  version: z.string().min(1),
  date: z.iso.date().nullable(),
  notes: z.string(),
  /** Leading plain-text summary paragraph before headings or bullet lists, when present. */
  summary: z.string().min(1).nullable().optional(),
  releaseTasks: ReleaseTasksSchema.nullable().optional(),
});
export type ChangelogSection = z.infer<typeof ChangelogSectionSchema>;

export const ChangelogIssueSchema = z.strictObject({
  reason: z.enum([
    'invalid-heading',
    'duplicate-version',
    'release-tasks-without-heading',
    'duplicate-release-tasks',
    'invalid-release-tasks-yaml',
    'duplicate-release-tasks-field',
    'invalid-release-tasks',
    'unclosed-fence',
  ]),
  version: z.string().nullable(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  field: z.string(),
  message: z.string(),
});
export type ChangelogIssue = z.infer<typeof ChangelogIssueSchema>;
