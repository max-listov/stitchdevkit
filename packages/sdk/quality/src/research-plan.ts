/**
 * What was taken from a research: the items of its plan, each with the state its own lines give it.
 *
 * The plan of a research is written like the plan of a task, and three labels of its own stand under an item: the
 * task that does it, and the number before and after. They are read here and not by the reader of a task, because
 * the evidence of a task holds the same words as prose. An item counts as taken once both numbers are there or once
 * it was rejected, so the share is counted from the text and nobody writes it by hand.
 */
import { z } from 'zod';
import { proseMask } from '../../src/markdown-fence.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import {
  type DocumentVocabulary,
  LABEL_COLON,
  labelPattern,
  labelWithColon,
  RESEARCH_ITEM_KEYS,
  type ResearchItemKey,
  spellingPattern,
  TASK_FIELD_KEYS,
} from './document-vocabulary.ts';
import { type TaskBodyItem, taskBodyOf } from './task-body.ts';
import { bodyLines } from './task-body-lines.ts';

/** Nobody took it yet; a task holds it, or it lacks a number; done and measured; decided against. */
export const ResearchItemStateSchema = z.enum(['open', 'task', 'measured', 'rejected']);
export type ResearchItemState = z.infer<typeof ResearchItemStateSchema>;

export const ResearchPlanItemSchema = z.strictObject({
  line: z.number().int().positive(),
  text: z.string(),
  state: ResearchItemStateSchema,
  /** The tasks that do it, as written: a file of this repository, or `owner/repository:file.md`. */
  tasks: z.array(z.string().min(1)),
  /** What was measured before the work and after it, or `null` for a line that is not there. */
  before: z.string().nullable(),
  after: z.string().nullable(),
});
export type ResearchPlanItem = z.infer<typeof ResearchPlanItemSchema>;

export const ResearchPlanSchema = z.strictObject({
  items: z.array(ResearchPlanItemSchema),
  counts: z.strictObject({
    open: z.number().int().nonnegative(),
    task: z.number().int().nonnegative(),
    measured: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
  /** The measured and the rejected of all, rounded down; `null` for a research without items. */
  percent: z.number().int().min(0).max(100).nullable(),
});
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

const DATES_AND_TIMES =
  /\d{4}-\d{2}-\d{2}|(?<!\d)[+-]?\d{1,2}:\d{2}(?::\d{2})?(?!\d)|UTC[+-]\d+/g;

/** Whether a line says a number that was measured. The moment of the measurement is not one. */
const hasNumber = (written: string | null): boolean =>
  written !== null && /\p{N}/u.test(written.replace(DATES_AND_TIMES, ' '));

const FOREIGN_KEY = /^[\w.-]+\/[\w.-]+$/;

function isTaskReference(written: string): boolean {
  const read = parseBacklogReference(written);
  if (!read.ok) return false;
  return (
    read.reference.kind === 'task' ||
    (read.reference.kind === 'foreign-task' && FOREIGN_KEY.test(read.reference.key))
  );
}

/** The names of one `Task:` line: what stands in backticks, else what commas separate. */
function namesOf(written: string): string[] {
  const quoted = [...written.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '');
  return (quoted.length > 0 ? quoted : written.split(','))
    .map((name) => name.trim())
    .filter((name) => name !== '');
}

type Labels = Record<ResearchItemKey, string[]>;

/** The labelled lines under an item, up to the line the next one starts on. */
function labelsUnder(
  lines: readonly string[],
  prose: readonly boolean[],
  from: number,
  to: number,
  vocabulary: DocumentVocabulary,
): Labels {
  const said: Labels = { task: [], before: [], after: [] };
  const label = new RegExp(
    `^([ \\t]{2,})(${spellingPattern(RESEARCH_ITEM_KEYS.flatMap((key) => vocabulary.researchItem[key]))})${LABEL_COLON}[ \\t]*(.*)$`,
    'u',
  );
  const other = new RegExp(
    `^[ \\t]{2,}(?:- \\[[ xX]\\]|(?:${labelPattern(vocabulary, TASK_FIELD_KEYS)})${LABEL_COLON})`,
    'u',
  );
  let open: string[] | null = null;
  let step = Number.POSITIVE_INFINITY;
  for (let index = from; index < to; index += 1) {
    const line = lines[index] ?? '';
    if (!prose[index]) continue;
    if (/^\S/.test(line)) break;
    const match = label.exec(line);
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    /* What stands deeper than a step belongs to the step. */
    if (match !== null && indent <= step) {
      const key = RESEARCH_ITEM_KEYS.find((one) =>
        vocabulary.researchItem[one].includes(match[2] ?? ''),
      );
      open = key === undefined ? null : said[key];
      open?.push(match[3] ?? '');
    } else if (other.test(line)) {
      open = null;
      if (/^[ \t]+- \[/.test(line)) step = indent;
    } else if (line.trim() === '') open = null;
    else if (open !== null) open.push(`${open.pop() ?? ''} ${line.trim()}`.trim());
  }
  return said;
}

/** A line that is there and holds nothing is the same as none. */
const joined = (written: readonly string[]): string | null =>
  written.join('; ').trim() || null;

function readItem(item: TaskBodyItem, labels: Labels): ResearchPlanItem {
  const [before, after] = [joined(labels.before), joined(labels.after)];
  const tasks = [
    ...labels.task.flatMap(namesOf),
    ...(item.state === 'moved' ? namesOf(item.text).filter(isTaskReference) : []),
  ];
  const state: ResearchItemState =
    item.state === 'rejected'
      ? 'rejected'
      : item.state === 'done' && hasNumber(before) && hasNumber(after)
        ? 'measured'
        : item.state === 'open' && tasks.length === 0
          ? 'open'
          : 'task';
  return { line: item.line, text: item.text, state, tasks, before, after };
}

interface ReadItem {
  readonly written: TaskBodyItem;
  readonly item: ResearchPlanItem;
}

function itemsOf(text: string, vocabulary: DocumentVocabulary): ReadItem[] {
  const body = bodyLines(text);
  const prose = proseMask(body.lines);
  return taskBodyOf(body, vocabulary)
    .items.filter(({ section }) => section === 'plan')
    .map((written) => ({
      written,
      item: readItem(
        written,
        labelsUnder(
          body.lines,
          prose,
          written.line - body.offset,
          body.lines.length,
          vocabulary,
        ),
      ),
    }));
}

/** The plan of a research, from its text alone: the items, how many stand how, and the share that was taken. */
export function readResearchPlan(
  text: string,
  vocabulary: DocumentVocabulary,
): ResearchPlan {
  const items = itemsOf(text, vocabulary).map(({ item }) => item);
  const counts = { open: 0, task: 0, measured: 0, rejected: 0 };
  for (const { state } of items) counts[state] += 1;
  return {
    items,
    counts,
    percent:
      items.length === 0
        ? null
        : Math.floor(((counts.measured + counts.rejected) * 100) / items.length),
  };
}

/** An action, a dash and why: `buy a second machine — the line is empty`. */
const WITH_REASON = /\S\s*(?:\s[—–-]+\s|——)\s*\S/u;

/** What the plan of a research says and does not prove, with the line of each item. */
export function researchPlanFindings(
  text: string,
  vocabulary: DocumentVocabulary,
): { line: number; message: string }[] {
  const label = (key: ResearchItemKey) => `${vocabulary.researchItem[key][0] ?? key}:`;
  return itemsOf(text, vocabulary).flatMap(({ written, item }) => {
    const messages: string[] = [];
    if (written.state === 'done')
      for (const key of ['before', 'after'] as const) {
        const said = item[key];
        if (!hasNumber(said))
          messages.push(
            said === null
              ? `ticked without "${label(key)}": write the number under it, or leave the item open`
              : `"${label(key)}" has no number: write what was measured, with its unit and time`,
          );
      }
    if (written.state === 'rejected' && !WITH_REASON.test(written.text))
      messages.push(
        `rejected without a reason: write "- ${labelWithColon(vocabulary, 'rejected')} <what> — <reason>"`,
      );
    for (const task of item.tasks)
      if (!isTaskReference(task))
        messages.push(
          `"${task}" is no task: write the file name of one of this repository, or owner/repository:file.md`,
        );
    return messages.map((message) => ({ line: item.line, message }));
  });
}
