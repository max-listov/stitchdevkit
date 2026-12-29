import { z } from 'zod';
import { documentStamp } from './document-stamp.ts';
import { type TaskCheck, TaskCheckSchema } from './task-check.ts';
import { type NamedTaskItem, taskItemOf } from './task-text.ts';

/** A run a task is to wait for. */
export interface AskedCheck {
  readonly run: string;
  readonly project: string | undefined;
  readonly parts: readonly string[] | undefined;
  /** The items it proves; every open acceptance item when none is named. */
  readonly items: readonly string[];
}

/** `YYYY-MM-DD HH:MM:SS +HH:MM`: a stamp with its seconds. */
export function documentSecond(at: Date, zone: string): string {
  const stamp = documentStamp(at, zone);
  const seconds = String(at.getUTCSeconds()).padStart(2, '0');
  return `${stamp.slice(0, 16)}:${seconds}${stamp.slice(16)}`;
}

/** Words by which an item is found again when others are written before it. */
function wordsOf(item: NamedTaskItem, items: readonly NamedTaskItem[]): string {
  const start =
    item.text.length <= 60 ? item.text : item.text.slice(0, 60).replace(/\s+\S*$/, '');
  const same = items.filter(({ text }) => text.includes(start));
  return same.length === 1 ? start : item.text;
}

/** The checks of a task with one more: an item asked of the same run again waits for the new one only. */
export function checksWith(
  checks: readonly TaskCheck[],
  asked: AskedCheck,
  items: readonly NamedTaskItem[],
  since: string,
): TaskCheck[] {
  const chosen =
    asked.items.length > 0
      ? asked.items.map((name) => taskItemOf(items, name))
      : items.filter(({ id, state }) => id.startsWith('a') && state === 'open');
  const closed = chosen.find(({ state }) => state !== 'open');
  if (closed !== undefined)
    throw new Error(`task-item-not-open: ${closed.id} ${closed.text}`);
  if (chosen.length === 0)
    throw new Error('task-check-items-required: no acceptance item is open; name items');
  const words = [...new Set(chosen.map((item) => wordsOf(item, items)))];
  const kept = checks.flatMap((check) => {
    if (check.run !== asked.run) return [check];
    const left = check.items.filter((item) => !words.includes(item));
    return left.length === 0 ? [] : [{ ...check, items: left }];
  });
  const { run, project, parts } = asked;
  const added = TaskCheckSchema.safeParse({
    run,
    ...(project === undefined ? {} : { project }),
    ...(parts === undefined ? {} : { parts }),
    items: words,
    since,
  });
  if (!added.success)
    throw new Error(`task-check-invalid: ${z.prettifyError(added.error)}`);
  return [...kept, added.data];
}
