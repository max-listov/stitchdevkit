import { readRuns } from '../../src/run-record.ts';
import type { RunTime } from '../../src/run-times.ts';
import {
  describeSettledList,
  type SaidOf,
  type SettledList,
  settleCheckList,
} from './check-list-settle.ts';
import { documentPassportAt } from './document-passport.ts';
import { documentStamp } from './document-stamp.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
} from './document-stamp-zone.ts';
import { describeProject } from './project/describe.ts';
import { describeMachineProjects } from './project/machine.ts';
import { answerCheck, type TaskCheck } from './task-check.ts';
import { type FoundTask, projectTasks } from './task-find.ts';
import { changeTask, type SettleChecks } from './task-move.ts';
import { TaskNotFinishedError } from './task-open-work.ts';
import { taskItemOf } from './task-text.ts';

/*
 * The result of a run comes into every task that waits for it from the record the run left. Two that do it at
 * once agree: each task is read again under its lock, and an answer already written is not written twice.
 */

/** What became of one task that waited. */
export interface SettledTask {
  readonly name: string;
  readonly file: string;
  /** `waiting`: no run has answered; `partly`: some have; `closed`: it has gone to `done`. */
  readonly state: 'waiting' | 'partly' | 'returned' | 'proven' | 'closed';
  /** Each run it waited for and what that said. */
  readonly said: readonly string[];
}

/** One task as an operator reads it. */
export function describeSettled({ name, state, said }: SettledTask): string[] {
  const now = {
    waiting: 'still waits',
    partly: 'waits for the other runs',
    returned: 'is returned: a run it waited for failed',
    proven: 'is proven by its runs and has other items open',
    closed: 'is done',
  }[state];
  return [`${name} ${now}`, ...said.map((line) => `  ${line}`)];
}

const withoutAnswer = ({ passed, failed }: TaskCheck) =>
  passed === undefined && failed === undefined;

/** The checks with their answers, and the items every run they waited for has proven. */
function settling(
  answers: ReadonlyMap<string, string | { failed: string } | { passed: string }>,
): SettleChecks {
  return (card, items) => {
    const answered = card.checkedBy.map((check): TaskCheck => {
      const answer = withoutAnswer(check)
        ? answers.get(JSON.stringify(check))
        : undefined;
      return answer === undefined || typeof answer === 'string'
        ? check
        : { ...check, ...answer };
    });
    const open = new Set<string>();
    const proofs = new Map<string, string[]>();
    for (const { items: named, passed } of answered)
      for (const item of named) {
        if (passed === undefined) open.add(item);
        else proofs.set(item, [...(proofs.get(item) ?? []), passed]);
      }
    const ticks = [...proofs].flatMap(([item, evidence]) =>
      open.has(item) || taskItemOf(items, item).state !== 'open'
        ? []
        : [{ item, evidence: evidence.join('; ') }],
    );
    const checks = answered.flatMap((check) => {
      const left = check.items.filter((item) => open.has(item));
      return left.length === 0 ? [] : [{ ...check, items: left }];
    });
    return { checks, ticks };
  };
}

export interface SettleOptions {
  /** A directory of the project the tasks are of. */
  readonly cwd: string;
  /** Where the records of runs are (`nodeRunProgressRoot`). */
  readonly progressRoot: string;
  readonly environment: StampEnvironment;
  /** Only the tasks that wait for this run. */
  readonly label?: string;
}

/**
 * What a run tells at its end, to the tasks of the project it is kept under. `project` is the one the run was
 * given by name: a run of a copy of the tree stands in a directory that has no tasks, or has a copy of them.
 *
 * A directory with no project, or one whose tasks cannot be read, has nobody to tell: that is said by `devkit
 * quality check` and by `devkit task settle`, and not by every run there. A project that was named and that
 * nobody finds is said (`task-project-not-found`).
 */
export async function tellTaskChecks({
  project,
  ...options
}: SettleOptions & { readonly project?: string }): Promise<string[]> {
  const cwd = await taskDirectory(options.cwd, project);
  // tolerates: a project that cannot be read; its own check names it.
  const tasks = await projectTasks(cwd, OPEN_STAGES).catch(() => []);
  if (tasks.length === 0) return [];
  return [
    ...(await settleTaskChecks({ ...options, cwd })).flatMap(describeSettled),
    ...(await settleCheckLists({ ...options, cwd })).flatMap(describeSettledList),
  ];
}

const OPEN_STAGES = ['in-progress', 'planned', 'inbox'] as const;

/** Write what the ended runs say into the common lists of the project (`check-list.ts`). */
export async function settleCheckLists(options: SettleOptions): Promise<SettledList[]> {
  const { cwd, environment, label } = options;
  const runsOf = await runsReader(options);
  const settled: SettledList[] = [];
  for (const list of await projectTasks(cwd, OPEN_STAGES)) {
    if ((list.card.progress?.acceptance.total ?? 0) === 0) continue;
    const { zone } = await resolveDocumentStampZone({
      file: list.absolute,
      governing: await documentPassportAt(list.absolute),
      environment,
    });
    const said = await settleCheckList(list, {
      runsOf,
      saidOf: saidIn(zone),
      environment,
      cwd,
      label,
    });
    if (said !== null) settled.push(said);
  }
  return settled;
}

/** The runs of a check, each label read once. */
async function runsReader({ cwd, progressRoot }: SettleOptions) {
  const own = (await describeProject(cwd)).project;
  const kept = new Map<string, RunTime[]>();
  return async (check: TaskCheck): Promise<RunTime[]> => {
    const key = { label: check.run, project: check.project ?? own };
    const name = JSON.stringify(key);
    const known = kept.get(name);
    if (known !== undefined) return known;
    const runs = (await readRuns(progressRoot, { key })).flatMap((read) => read.runs);
    kept.set(name, runs);
    return runs;
  };
}

/** A run and what it said, as the evidence of an item. */
const saidIn =
  (zone: string): SaidOf =>
  ({ run }, kind, parts, runs) =>
    [
      `\`${run}\`${parts.length === 0 ? '' : ` (${parts.join(', ')})`} ${kind}`,
      documentStamp(new Date(runs[0]?.finishedAt ?? 0), zone),
      ...runs.map(({ id }) => `\`${id}\``),
    ].join(', ');

/** Where the tasks of the project of a run are: where the machine keeps the project, else where the run stands. */
async function taskDirectory(cwd: string, named: string | undefined): Promise<string> {
  // tolerates: a directory of no project; the run may have named one.
  const here = await describeProject(cwd).catch(() => null);
  const project = named ?? here?.project ?? null;
  if (project === null) return cwd;
  // tolerates: a machine whose folders cannot be asked; the directory of the run is left.
  const machine = await describeMachineProjects({ near: [cwd] }).catch(() => null);
  const kept =
    machine?.status === 'found'
      ? machine.projects.find((one) => one.project === project)
      : undefined;
  if (kept !== undefined) return kept.dir;
  if (here?.project === project) return cwd;
  throw new Error(
    `task-project-not-found: ${project} is not in ${cwd}, and ${machine?.status === 'found' ? `${machine.folder} has no checkout of it` : (machine?.detail ?? 'the projects of this machine cannot be read')}`,
  );
}

/**
 * Write what the ended runs of this machine say into the tasks that wait for them.
 *
 * An item every run of it has proven is ticked with the run as its evidence. A failed part returns the task: the
 * check stays with `failed` until it is asked again. A task with nothing open left goes to `done`.
 */
export async function settleTaskChecks(options: SettleOptions): Promise<SettledTask[]> {
  const { cwd, label } = options;
  const waiting = (await projectTasks(cwd, ['in-progress'])).filter(({ card }) =>
    card.checkedBy.some(
      (check) => withoutAnswer(check) && (label === undefined || check.run === label),
    ),
  );
  if (waiting.length === 0) return [];
  const runsOf = await runsReader(options);
  const settled: SettledTask[] = [];
  for (const task of waiting) settled.push(await settleTask(task, runsOf, options));
  return settled;
}

async function settleTask(
  { card, absolute }: FoundTask,
  runsOf: (check: TaskCheck) => Promise<RunTime[]>,
  { environment, cwd }: SettleOptions,
): Promise<SettledTask> {
  const { zone } = await resolveDocumentStampZone({
    file: absolute,
    governing: await documentPassportAt(absolute),
    environment,
  });
  const said: string[] = [];
  const answers = new Map<string, { failed: string } | { passed: string }>();
  for (const check of card.checkedBy.filter(withoutAnswer)) {
    const { verdict, runs } = answerCheck(check, await runsOf(check));
    if (verdict.kind === 'silent' || runs.length === 0) {
      said.push(`${check.run}: ${verdict.kind === 'silent' ? verdict.why : ''}`);
      continue;
    }
    const parts = verdict.kind === 'failed' ? verdict.parts : (check.parts ?? []);
    const text = saidIn(zone)(check, verdict.kind, parts, runs);
    said.push(text);
    answers.set(
      JSON.stringify(check),
      verdict.kind === 'failed' ? { failed: text } : { passed: text },
    );
  }
  const result = { name: card.name, said };
  if (answers.size === 0) return { ...result, file: absolute, state: 'waiting' };
  const writer = { signer: null, environment, callerDirectory: cwd };
  await changeTask(absolute, { kind: 'settle', settle: settling(answers) }, writer);
  if ([...answers.values()].some((answer) => 'failed' in answer))
    return { ...result, file: absolute, state: 'returned' };
  try {
    const { file } = await changeTask(absolute, { kind: 'done' }, writer);
    return { ...result, file, state: 'closed' };
  } catch (error) {
    /* Something of it is still open: the refusal of `done` is the judge of that, and names it. */
    if (!(error instanceof TaskNotFinishedError)) throw error;
    const [left] = (await projectTasks(cwd, ['in-progress'])).filter(
      (task) => task.absolute === absolute,
    );
    return {
      ...result,
      file: absolute,
      state: left?.card.checkedBy.some(withoutAnswer) ? 'partly' : 'proven',
    };
  }
}
