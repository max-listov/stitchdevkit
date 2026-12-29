import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { RunTaskSchema, renameRunTask } from './run-origin.ts';

/** A plan may have hundreds of steps; a row of the line needs its first ones. */
const MOST_NAMES_SHOWN = 64;
/** One run serves the requests that came while it waited, not a whole backlog. */
export const MOST_RUN_TASKS = 20;

const StepNameSchema = z.string().trim().min(1).max(200);

/** The names a reader of the line gets. */
export const RunStepNamesSchema = z.array(StepNameSchema).min(1).max(MOST_NAMES_SHOWN);
/** The tasks after the first one. */
export const MoreRunTasksSchema = z
  .array(RunTaskSchema)
  .min(1)
  .max(MOST_RUN_TASKS - 1);

/** One task, or several when one run is for several. */
export type RunTasks = string | readonly string[];

/** The parts of a run by their names in order. */
export interface RunSteps {
  readonly names: readonly string[];
  /** The command itself runs or counts these parts, so other names for them would be untrue. */
  readonly fixed: boolean;
}

/** What a run is for and what it will do, in the words of its caller. */
export interface RunDescription {
  readonly tasks: readonly string[];
  readonly steps: RunSteps;
}

export const NO_RUN_STEPS: RunSteps = { names: [], fixed: false };

/** Each task once: requests of one card are one task. */
export function runTaskList(tasks: RunTasks | null | undefined): string[] {
  if (tasks === null || tasks === undefined) return [];
  return [...new Set(typeof tasks === 'string' ? [tasks] : tasks)];
}

/** The first task and the others, as every record of a run has them. */
export function firstAndMoreTasks(tasks: RunTasks | null | undefined): {
  task: string | null;
  moreTasks: string[];
} {
  const [task = null, ...moreTasks] = runTaskList(tasks);
  return { task, moreTasks };
}

/** The value of `--steps` and `--progress-steps`; `null` when it is no list of different names. */
export function parseStepNames(text: string): string[] | null {
  const read = z.array(StepNameSchema).min(1).safeParse(text.split(','));
  return read.success && new Set(read.data).size === read.data.length ? read.data : null;
}

/**
 * `run-places/description-<id>.json`, beside the record of a waiter and then of its place. A waiter has
 * one when it will read it again at its start, so what was changed in the line is what the run says of
 * itself afterwards. A file of its own, as every record there is: an older DevKit on the node reads the
 * others strictly, and finds the first task where it always was, in `origin-<id>.json`.
 */
const RunDescriptionRecordSchema = z.strictObject({
  schema: z.literal('run-description/v1'),
  id: z.uuid(),
  tasks: z.array(RunTaskSchema).max(MOST_RUN_TASKS),
  steps: z.strictObject({ names: z.array(StepNameSchema), fixed: z.boolean() }),
});

function descriptionFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `description-${z.uuid().parse(id)}.json`);
}

/** Written in the directory the record of the same id made, the first task in its origin too. */
export async function writeRunDescription(
  stateRoot: string,
  id: string,
  { tasks, steps }: RunDescription,
): Promise<void> {
  const record = RunDescriptionRecordSchema.parse({
    schema: 'run-description/v1',
    id,
    tasks,
    steps: { names: steps.names, fixed: steps.fixed },
  });
  await writeFileAtomic(
    descriptionFile(stateRoot, id),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
  await renameRunTask(stateRoot, id, record.tasks[0] ?? null);
}

/** `null` for a run that reads none: one of an earlier DevKit, or one that said nothing more. */
export async function readRunDescription(
  stateRoot: string,
  id: string,
): Promise<RunDescription | null> {
  const raw = await orNullWhenAbsent(() =>
    readFile(descriptionFile(stateRoot, id), 'utf8'),
  );
  if (raw === null) return null;
  const { tasks, steps } = RunDescriptionRecordSchema.parse(JSON.parse(raw));
  return { tasks, steps };
}

/**
 * What a row of the queue says of it; a field with nothing to say is absent. The first task is said here
 * too: the origin file gets it a moment later, and a row would name the old one beside the new others.
 */
export function describedRow(description: RunDescription | null): {
  task?: string;
  moreTasks?: string[];
  steps?: string[];
  moreSteps?: number;
} {
  if (description === null) return {};
  const [task, ...moreTasks] = description.tasks;
  const { names } = description.steps;
  const moreSteps = names.length - MOST_NAMES_SHOWN;
  return {
    ...(task === undefined ? {} : { task }),
    ...(moreTasks.length === 0 ? {} : { moreTasks }),
    ...(names.length === 0 ? {} : { steps: names.slice(0, MOST_NAMES_SHOWN) }),
    ...(moreSteps > 0 ? { moreSteps } : {}),
  };
}

export async function removeRunDescription(stateRoot: string, id: string): Promise<void> {
  await rm(descriptionFile(stateRoot, id), { force: true });
}
