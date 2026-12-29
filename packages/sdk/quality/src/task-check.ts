import { z } from 'zod';
import { stampInstant } from './document-time.ts';
import type { TaskCard } from './task-card-schema.ts';

/*
 * A task whose code is written waits for a run that checks it together with others. The run is named in the
 * header, and its result comes into the task from the record of the run, not from a hand.
 */

const SINCE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}):([0-5]\d)( [+-]\d{2}:\d{2})$/;
const LineSchema = z.string().trim().min(1).max(500);

/** The moment of `since`, in epoch milliseconds: a stamp with its seconds, `2026-01-31 10:00:05 +02:00`. */
export function checkInstant(since: string): number | null {
  const parts = SINCE.exec(since.trim());
  if (parts === null) return null;
  const minute = stampInstant(`${parts[1]}${parts[3]}`);
  return minute === null ? null : minute + Number(parts[2]) * 1_000;
}

/** One run a task waits for: which parts of it, which items they prove, and how it ended. */
export const TaskCheckSchema = z.strictObject({
  /** The label of the run (`devkit run --label`). */
  run: LineSchema,
  /** The project the run is kept under, when it is not the task's own. */
  project: LineSchema.optional(),
  /** The steps of the run that are about this task; the whole run without them. */
  parts: z.array(LineSchema).min(1).max(64).optional(),
  /** The items the run proves, each by words only it has. */
  items: z.array(LineSchema).min(1).max(64),
  /** When the code was written: a run on older sources says nothing about it. */
  since: z
    .string()
    .refine(
      (value) => checkInstant(value) !== null,
      'expected YYYY-MM-DD HH:MM:SS +HH:MM',
    ),
  /** What the run answered, once it did. */
  passed: LineSchema.optional(),
  failed: LineSchema.optional(),
});
export type TaskCheck = z.infer<typeof TaskCheckSchema>;
export const TaskChecksSchema = z.array(TaskCheckSchema);

/** What a judgement needs of the record of a run (`RunTime`). */
export interface CheckingRun {
  readonly id: string;
  readonly label: string;
  readonly project: string | null;
  readonly status: 'passed' | 'failed' | 'aborted';
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly sourcesAt: string | null;
  readonly stepsJudged: boolean;
  readonly steps: readonly { readonly name: string; readonly status: string }[];
}

/** What one run says about one check; `silent` leaves the task waiting and says why. */
export type CheckVerdict =
  | { readonly kind: 'passed' }
  | { readonly kind: 'failed'; readonly parts: readonly string[] }
  | { readonly kind: 'silent'; readonly why: string };

export function judgeCheck(check: TaskCheck, run: CheckingRun): CheckVerdict {
  const silent = (why: string): CheckVerdict => ({ kind: 'silent', why });
  const since = checkInstant(check.since);
  if (since === null) return silent('since-unreadable');
  if (Date.parse(run.sourcesAt ?? run.startedAt) < since) return silent('older-sources');
  if (check.parts === undefined)
    return run.status === 'aborted'
      ? silent('run-stopped')
      : run.status === 'failed'
        ? { kind: 'failed', parts: [] }
        : { kind: 'passed' };
  const parts = check.parts.map((name) => ({
    name,
    status: run.steps.find((step) => step.name === name)?.status ?? null,
  }));
  const failed = parts.filter(({ status }) => status === 'failed');
  if (failed.length > 0) return { kind: 'failed', parts: failed.map(({ name }) => name) };
  const absent = parts.filter(({ status }) => status === null);
  if (absent.length > 0)
    return silent(`no-such-part: ${absent.map(({ name }) => name).join(', ')}`);
  if (parts.some(({ status }) => status !== 'passed')) return silent('part-not-reached');
  if (run.status !== 'passed' && !run.stepsJudged) return silent('parts-not-judged');
  return { kind: 'passed' };
}

/**
 * What is going on with a task in work: `writing`; `checking` when every open item of it waits for a run;
 * `returned` when a run it waited for failed. `null` for a task that is not in work.
 */
export type TaskWorkState = 'writing' | 'checking' | 'returned';

export function taskWorkState(
  card: Pick<TaskCard, 'stage' | 'checkedBy' | 'progress'>,
): TaskWorkState | null {
  if (card.stage !== 'in-progress') return null;
  if (card.checkedBy.some(({ failed }) => failed !== undefined)) return 'returned';
  if (card.checkedBy.length === 0) return 'writing';
  if (card.progress === null) return 'checking';
  const { plan, acceptance, other } = card.progress;
  const open = [plan, acceptance, other].reduce(
    (sum, { done, total }) => sum + total - done,
    0,
  );
  const awaited = new Set(card.checkedBy.flatMap(({ items }) => items)).size;
  return open <= awaited ? 'checking' : 'writing';
}
