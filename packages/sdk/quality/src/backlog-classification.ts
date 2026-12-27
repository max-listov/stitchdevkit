import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveBacklogContractSettings } from './backlog-contract-settings.ts';
import { readPassportForCatalog } from './passport.ts';
import { readPlanTasks } from './plan-tasks.ts';
import { resolveBacklogRoots } from './repository-layout.ts';

const CountsSchema = z.strictObject({
  tasks: z.number().int().nonnegative(),
  missingCategory: z.number().int().nonnegative(),
  missingPriority: z.number().int().nonnegative(),
  missingEither: z.number().int().nonnegative(),
  missingBoth: z.number().int().nonnegative(),
});
const ProjectSchema = z.strictObject({
  root: z.string(),
  repositoryKey: z.string().nullable(),
  status: z.enum(['examined', 'unavailable']),
  counts: CountsSchema.nullable(),
  unreadable: z.array(z.string()),
  error: z.string().nullable(),
});
type Project = z.infer<typeof ProjectSchema>;

/** A read-only inventory before edits; missing fields are counted regardless of their dates. */
export const BacklogClassificationSchema = z.strictObject({
  schema: z.literal('backlog-classification/v1'),
  projects: z.array(ProjectSchema),
});
type BacklogClassification = z.infer<typeof BacklogClassificationSchema>;

function missing(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

async function inspectProject(root: string): Promise<Project> {
  let repositoryKey: string | null = null;
  try {
    await realpath(root);
    const settings = await resolveBacklogContractSettings(
      { root },
      readPassportForCatalog,
    );
    repositoryKey = settings.repositoryKey ?? null;
    const resolved = await resolveBacklogRoots(root, settings.backlogRoots);
    const read = await readPlanTasks(root, resolved.roots);
    if (read.unreadable.length > 0)
      return {
        root,
        repositoryKey,
        status: 'unavailable',
        counts: null,
        unreadable: read.unreadable,
        error: 'task headers could not be read; complete counts are unknown',
      };
    const tasks = read.tasks.filter((task) => task.stage !== 'done');
    const category = tasks.filter((task) => missing(task.fields.category));
    const priority = tasks.filter((task) => missing(task.fields.priority));
    return {
      root,
      repositoryKey,
      status: 'examined',
      counts: {
        tasks: tasks.length,
        missingCategory: category.length,
        missingPriority: priority.length,
        missingEither: tasks.filter(
          (task) => missing(task.fields.category) || missing(task.fields.priority),
        ).length,
        missingBoth: tasks.filter(
          (task) => missing(task.fields.category) && missing(task.fields.priority),
        ).length,
      },
      unreadable: [],
      error: null,
    };
  } catch (error) {
    return {
      root,
      repositoryKey,
      status: 'unavailable',
      counts: null,
      unreadable: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Only explicit project roots are inspected, using their declared backlog layout. */
export async function inspectBacklogClassification(
  roots: readonly string[],
): Promise<BacklogClassification> {
  const projects: Project[] = [];
  for (const root of new Set(roots.map((entry) => path.resolve(entry))))
    projects.push(await inspectProject(root));
  projects.sort(
    (a, b) =>
      (b.counts?.missingEither ?? -1) - (a.counts?.missingEither ?? -1) ||
      a.root.localeCompare(b.root),
  );
  return BacklogClassificationSchema.parse({
    schema: 'backlog-classification/v1',
    projects,
  });
}

export function describeBacklogClassification(report: BacklogClassification): string {
  return report.projects
    .map(({ root, repositoryKey, counts, error, unreadable }) => {
      const label = `${repositoryKey ?? root}${repositoryKey === null ? '' : ` (${root})`}`;
      return counts === null
        ? `? ${label}: ${error}${unreadable.length === 0 ? '' : `: ${unreadable.join(', ')}`}`
        : `${label}: ${counts.tasks} unclosed tasks; ${counts.missingEither} missing category or priority (${counts.missingBoth} missing both; category ${counts.missingCategory}, priority ${counts.missingPriority})`;
    })
    .join('\n');
}
