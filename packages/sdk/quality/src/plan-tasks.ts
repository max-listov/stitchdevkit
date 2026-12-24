import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { backlogFileLocation } from './backlog-file-location.ts';
import { markdownDirectory } from './backlog-files.ts';
import { BACKLOG_STAGES, type BacklogStage } from './backlog-reference.ts';
import { readTaskCard } from './task-card.ts';

/** What a project's own plan checks read of a task, from the directory and the header. */
export interface PlanTask {
  readonly file: string;
  readonly stage: BacklogStage;
  /** The whole header, for fields a project declares for itself. */
  readonly fields: Readonly<Record<string, unknown>>;
  /** Tasks of this backlog the task waits for; a reference into another repository is not one. */
  readonly dependsOn: readonly string[];
  /** Tasks this one is `part-of`. */
  readonly parents: readonly string[];
}

/** A frozen task is not open: nothing works on it and no count of the plan holds it. */
export const isOpenTask = (task: Pick<PlanTask, 'stage'>): boolean =>
  task.stage !== 'done' && task.stage !== 'icebox';

function namesOf(value: unknown): string[] {
  const list = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (typeof entry !== 'string') return [];
    const name = entry.trim();
    return name.endsWith('.md') && !name.includes(':') ? [name] : [];
  });
}

/** One task from its text; `null` when its header cannot be read, which the backlog check reports. */
export function planTaskOf(
  file: string,
  stage: BacklogStage,
  text: string,
): PlanTask | null {
  const card = readTaskCard({ file, text, vocabulary: null });
  if (card.errors.some((error) => error.field === null) || card.relationIssues.length > 0)
    return null;
  const fields = card.header;
  return {
    file,
    stage,
    fields,
    dependsOn: namesOf(fields['depends-on']),
    parents: card.relations
      .filter((entry) => entry.relation === 'part-of')
      .map((entry) => entry.ref),
  };
}

/** Every task under the backlog roots, and the files whose header could not be read. */
export async function readPlanTasks(
  root: string,
  backlogRoots: readonly string[],
): Promise<{ tasks: PlanTask[]; unreadable: string[] }> {
  const tasks: PlanTask[] = [];
  const unreadable: string[] = [];
  for (const backlogRoot of backlogRoots) {
    let stages = 0;
    for (const stage of BACKLOG_STAGES) {
      const directory = path.join(root, backlogRoot, stage);
      const entries = await markdownDirectory(directory);
      if (entries === null) continue;
      stages += 1;
      unreadable.push(...entries.unreadable.map((absolute) => path.basename(absolute)));
      for (const absolute of entries.files) {
        const file = path.basename(absolute);
        if (
          backlogFileLocation(path.join(backlogRoot, stage, file), backlogRoots).kind !==
          'task'
        )
          continue;
        const task = planTaskOf(file, stage, await readFile(absolute, 'utf8'));
        if (task === null) unreadable.push(file);
        else tasks.push(task);
      }
    }
    /* A misspelled root would otherwise read as an empty backlog and agree with everything. */
    if (stages === 0) throw new Error(`${backlogRoot}: no backlog stage directory here`);
  }
  return { tasks, unreadable };
}
