import { readRuns } from '../../src/run-record.ts';
import type { RunTime } from '../../src/run-times.ts';
import { documentPassportAt } from './document-passport.ts';
import { documentStamp } from './document-stamp.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
} from './document-stamp-zone.ts';
import { describeProject } from './project/describe.ts';
import { type CheckVerdict, judgeCheck, type TaskCheck } from './task-check.ts';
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

interface Answer {
  readonly run: RunTime;
  readonly verdict: Exclude<CheckVerdict, { kind: 'silent' }>;
}

const withoutAnswer = ({ passed, failed }: TaskCheck) =>
  passed === undefined && failed === undefined;

/** The newest run that says anything about the check, or why none of them does. */
function answerTo(check: TaskCheck, runs: readonly RunTime[]): Answer | string {
  let why: string | null = null;
  for (const run of runs.toReversed()) {
    const verdict = judgeCheck(check, run);
    if (verdict.kind !== 'silent') return { run, verdict };
    if (verdict.why !== 'older-sources') why ??= verdict.why;
  }
  return why ?? 'no run of it has ended on sources that new';
}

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
 * What a run tells at its end. A directory with no project, or one whose tasks cannot be read, has nobody to
 * tell: that is said by `devkit quality check` and by `devkit task settle`, and not by every run there.
 */
export async function tellTaskChecks(options: SettleOptions): Promise<SettledTask[]> {
  // tolerates: a project that cannot be read; its own check names it.
  const tasks = await projectTasks(options.cwd, ['in-progress']).catch(() => []);
  return tasks.length === 0 ? [] : settleTaskChecks(options);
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
  const own = (await describeProject(cwd)).project;
  const kept = new Map<string, RunTime[]>();
  const runsOf = async (check: TaskCheck): Promise<RunTime[]> => {
    const key = { label: check.run, project: check.project ?? own };
    const name = JSON.stringify(key);
    const known = kept.get(name);
    if (known !== undefined) return known;
    const runs = (await readRuns(options.progressRoot, { key })).flatMap(
      (read) => read.runs,
    );
    kept.set(name, runs);
    return runs;
  };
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
    const answer = answerTo(check, await runsOf(check));
    if (typeof answer === 'string') {
      said.push(`${check.run}: ${answer}`);
      continue;
    }
    const { run, verdict } = answer;
    const parts = verdict.kind === 'failed' ? verdict.parts : (check.parts ?? []);
    const text = [
      `\`${check.run}\`${parts.length === 0 ? '' : ` (${parts.join(', ')})`} ${verdict.kind}`,
      documentStamp(new Date(run.finishedAt), zone),
      `\`${run.id}\``,
    ].join(', ');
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
