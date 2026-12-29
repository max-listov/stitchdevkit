import path from 'node:path';
import { type BacklogStage, parseBacklogReference } from './backlog-reference.ts';
import { documentPassportAt } from './document-passport.ts';
import { describeProject } from './project/describe.ts';
import { createTaskCardReader } from './task-card-reader.ts';
import type { TaskCard } from './task-card-schema.ts';

/** A task and where it lies on this disk. */
export interface FoundTask {
  readonly card: TaskCard;
  readonly absolute: string;
  /** The checkout it lies in. */
  readonly root: string;
}

const CLOSED: ReadonlySet<BacklogStage> = new Set(['done', 'icebox']);

/** The checkouts a command in `cwd` speaks of: every one of its project, or the one it stands in. */
async function checkoutsAt(
  cwd: string,
): Promise<{ dir: string; repository: string | null; role: string; current: boolean }[]> {
  const { checkouts, repository } = await describeProject(cwd);
  if (checkouts.length > 0) return checkouts;
  const governing = await documentPassportAt(path.join(cwd, 'task.md'));
  if (governing === null)
    throw new Error(`task-project-not-found: no .passport.json above ${cwd}`);
  return [{ dir: governing.directory, repository, role: 'source', current: true }];
}

/** The tasks of the project `cwd` stands in, in every checkout of it. */
export async function projectTasks(
  cwd: string,
  stages?: readonly BacklogStage[],
  named?: (name: string) => boolean,
  reader = createTaskCardReader(),
): Promise<FoundTask[]> {
  const found: FoundTask[] = [];
  for (const { dir } of await checkoutsAt(cwd)) {
    const { cards } = await reader.read(dir, {
      ...(stages === undefined ? {} : { stages }),
      ...(named === undefined ? {} : { named }),
    });
    for (const card of cards)
      if (card.stage !== null)
        found.push({ card, root: dir, absolute: path.join(dir, card.file) });
  }
  return found;
}

/** Whether a card is one somebody can still work on. */
export function isOpenTask({ card }: FoundTask): boolean {
  return card.stage !== null && !CLOSED.has(card.stage);
}

/**
 * The one task a command names: by its path, its file name with or without `.md`, the reference another
 * document has to it (`owner/repo:<name>.md`), or a part of the name that only one task has, an open one before a closed one.
 */
export async function findTask(
  cwd: string,
  asked: string,
  reader = createTaskCardReader(),
): Promise<FoundTask> {
  const absolute = path.resolve(cwd, asked);
  const reference = parseBacklogReference(asked);
  const name =
    reference.ok && reference.reference.kind === 'foreign-task'
      ? reference.reference.name
      : `${path.basename(asked, '.md')}.md`;
  /* A backlog keeps thousands of closed tasks: only those that may be the one are opened. */
  const tasks = await projectTasks(
    cwd,
    undefined,
    (file) => file === name || file.includes(asked),
    reader,
  );
  const whole = tasks.filter(
    (task) => task.absolute === absolute || task.card.name === name,
  );
  const part = tasks.filter(({ card }) => card.name.includes(asked));
  const matches =
    [
      whole.filter((task) => task.absolute === absolute),
      whole,
      part.filter(isOpenTask),
      part,
    ].find((candidates) => candidates.length > 0) ?? [];
  const [only] = matches;
  if (only !== undefined && matches.length === 1) return only;
  throw new Error(
    only === undefined
      ? `task-not-found: ${asked} is no task of the project at ${cwd}`
      : `task-ambiguous: ${asked} names ${matches.length} tasks\n${matches.map((task) => `  ${task.absolute}`).join('\n')}`,
  );
}

/** The checkout that keeps what is written of the project's work: its private working one where it has one. */
export async function taskHome(cwd: string): Promise<string> {
  const checkouts = await checkoutsAt(cwd);
  const working = checkouts.filter(({ role }) => role === 'private-workspace');
  const candidates = working.length > 0 ? working : checkouts;
  const home =
    candidates.find(({ current }) => current) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (home === undefined)
    throw new Error(
      `task-backlog-ambiguous: ${candidates.map(({ dir }) => dir).join(', ')}; run the command in one of them, or name a backlog with --backlog`,
    );
  return home.dir;
}

/** The backlog new tasks of the project go to. */
export async function newTaskBacklog(cwd: string): Promise<string> {
  const home = await taskHome(cwd);
  const { roots } = await createTaskCardReader().read(home);
  const [root] = roots;
  if (root === undefined || roots.length > 1)
    throw new Error(
      root === undefined
        ? `task-backlog-not-found: ${home} has no backlog`
        : `task-backlog-ambiguous: ${roots.join(', ')}; name one with --backlog`,
    );
  return path.join(home, root);
}
