import { z } from 'zod';
import {
  type CheckListKey,
  type DocumentVocabulary,
  LABEL_COLON,
} from './document-vocabulary.ts';
import { sectionHeadings, taskBodySectionOf } from './task-body.ts';
import { checkInstant, type TaskCheck, TaskCheckSchema } from './task-check.ts';
import { type NamedTaskItem, namedTaskItems } from './task-text.ts';

/*
 * The common list of a batch: a task whose items are the checks other tasks still owe.
 *
 * Several sessions write in one tree and one of them checks it. A task is closed when its code is written, and
 * its open items go here word for word, each with where it came from and what proves it. Nothing here reads a
 * clock or a disk.
 */

/** A run that proves an item: `run:<label>`, `run:<label>/<part>,<part>`, with `@<project>` for another one. */
export type CheckingRunName = Pick<TaskCheck, 'run' | 'parts' | 'project'>;

const RUN_NAME =
  /^run:([a-z0-9][a-z0-9-]{0,47})(?:\/([^@`]+))?(?:@([a-z0-9][a-z0-9-]*))?$/u;

export function parseRunName(text: string): CheckingRunName | null {
  const [, run, parts, project] = RUN_NAME.exec(text.trim()) ?? [];
  if (run === undefined) return null;
  const named = parts?.split(',').map((part) => part.trim());
  const read = TaskCheckSchema.pick({ run: true, parts: true, project: true }).safeParse({
    run,
    ...(named === undefined ? {} : { parts: named }),
    ...(project === undefined ? {} : { project }),
  });
  return read.success ? read.data : null;
}

export const writtenRunName = ({ run, parts, project }: CheckingRunName): string =>
  `run:${run}${parts === undefined ? '' : `/${parts.join(',')}`}${project === undefined ? '' : `@${project}`}`;

/** What proves an item: in words, by runs, or both; `isAfterRelease` when it can be seen only once it is out. */
export interface HowToCheck {
  readonly text: string;
  readonly isAfterRelease: boolean;
}

const AFTER = 'after:';

/** How a check is given to a command: words, the name of a run, or either after `after:`. */
export function parseHow(asked: string): HowToCheck | null {
  const said = asked.trim();
  const isAfterRelease = said.startsWith(AFTER);
  const text = (isAfterRelease ? said.slice(AFTER.length) : said)
    .replaceAll(/\s+/gu, ' ')
    .trim();
  if (text === '') return null;
  return { text: parseRunName(text) === null ? text : `\`${text}\``, isAfterRelease };
}

export interface CheckListEntry {
  readonly item: NamedTaskItem;
  /** The file name of the task it came from, and the item there. */
  readonly task: string;
  readonly taskItem: string | null;
  readonly session: string | null;
  /** When its code was written: a run on older sources says nothing about it. */
  readonly since: string | null;
  readonly how: HowToCheck | null;
  readonly runs: readonly CheckingRunName[];
  /** What a run said when it failed. */
  readonly returned: string | null;
  /** The lines of the item as they stand, the first one with its box. */
  readonly block: readonly string[];
}

const label = (vocabulary: DocumentVocabulary, key: CheckListKey): string =>
  vocabulary.checkList[key][0] ?? key;

const labelsOf = (vocabulary: DocumentVocabulary, key: CheckListKey): string =>
  vocabulary.checkList[key].map((word) => RegExp.escape(word)).join('|');

/** The value after a label, at the start of a line or after a full stop: a list kept by hand has both in one. */
function labelled(
  block: readonly string[],
  vocabulary: DocumentVocabulary,
  key: CheckListKey,
): string | null {
  const pattern = new RegExp(
    `(?:^\\s+|\\.\\s+)(?:${labelsOf(vocabulary, key)})${LABEL_COLON}\\s*(.*)$`,
    'u',
  );
  for (const line of block.slice(1)) {
    const value = pattern.exec(line)?.[1]?.trim();
    if (value) return value;
  }
  return null;
}

const FROM =
  /^`([^`]+\.md)`(?:, ([apo]\d+))?(?:, `([^`]+)`)?(?:, (\d{4}-\d{2}-\d{2} [\d:]{8} [+-]\d{2}:\d{2}))?/u;

function blockAt(lines: readonly string[], line: number): string[] {
  let end = line;
  while (/^[ \t]+\S/.test(lines[end] ?? '')) end += 1;
  return lines.slice(line - 1, end);
}

/** The checks of a list, in its order; an item without an origin is one of the list itself and is left out. */
export function checkListEntries(
  source: string,
  vocabulary: DocumentVocabulary,
): CheckListEntry[] {
  const lines = source.split('\n');
  return namedTaskItems(source, vocabulary).flatMap((item): CheckListEntry[] => {
    if (item.section !== 'acceptance' || (item.state !== 'open' && item.state !== 'done'))
      return [];
    const block = blockAt(lines, item.line);
    const from = FROM.exec(labelled(block, vocabulary, 'from') ?? '');
    if (from === null) return [];
    const [, task = '', taskItem = null, session = null, since = null] = from;
    const later = labelled(block, vocabulary, 'afterRelease');
    const text = later ?? labelled(block, vocabulary, 'how');
    return [
      {
        item,
        task,
        taskItem,
        session,
        since: since !== null && checkInstant(since) !== null ? since : null,
        how: text === null ? null : { text, isAfterRelease: later !== null },
        runs: [...(text ?? '').matchAll(/`([^`]+)`/gu)].flatMap(
          ([, name = '']) => parseRunName(name) ?? [],
        ),
        returned: labelled(block, vocabulary, 'returned'),
        block,
      },
    ];
  });
}

/** An item of a task as it goes into the list: its own lines, and what the list needs to know of it. */
export interface CarriedItem {
  readonly task: string;
  readonly taskItem: string;
  readonly session: string | null;
  readonly since: string;
  readonly how: HowToCheck;
  readonly block: readonly string[];
}

/** The lines of one item of a task, word for word. */
export const itemBlock = (source: string, item: NamedTaskItem): string[] =>
  blockAt(source.split('\n'), item.line);

function writtenEntry(carried: CarriedItem, vocabulary: DocumentVocabulary): string[] {
  const { task, taskItem, session, since, how, block } = carried;
  const origin = [
    `\`${task}\``,
    taskItem,
    ...(session === null ? [] : [`\`${session}\``]),
    since,
  ];
  return [
    ...block,
    `  ${label(vocabulary, 'from')}: ${origin.join(', ')}`,
    `  ${label(vocabulary, how.isAfterRelease ? 'afterRelease' : 'how')}: ${how.text}`,
  ];
}

const sameItem = (entry: CheckListEntry, { task, block }: CarriedItem): boolean =>
  entry.task === task &&
  entry.block[0]?.replace(/\[[ x]\]/u, '') === block[0]?.replace(/\[[ x]\]/u, '');

/** The list with these items at its end; one that stands there already, from an earlier try, is not written twice. */
export function withCarriedItems(
  source: string,
  carried: readonly CarriedItem[],
  vocabulary: DocumentVocabulary,
): string {
  const entries = checkListEntries(source, vocabulary);
  const added = carried
    .filter((one) => !entries.some((entry) => sameItem(entry, one)))
    .flatMap((one) => writtenEntry(one, vocabulary));
  if (added.length === 0) return source;
  const headings = sectionHeadings(source);
  const at = headings.findIndex(
    ({ heading }) => taskBodySectionOf(heading, vocabulary) === 'acceptance',
  );
  const heading = headings[at];
  if (heading === undefined)
    throw new Error(
      `check-list-section-required: the list has no section «${vocabulary.labels.acceptance[0]}»`,
    );
  const lines = source.split('\n');
  let end = (headings[at + 1]?.line ?? lines.length + 1) - 1;
  while (end > heading.line && (lines[end - 1] ?? '').trim() === '') end -= 1;
  lines.splice(end, 0, ...(end === heading.line ? [''] : []), ...added);
  return `${lines.join('\n').trimEnd()}\n`;
}

/** The entry not proven any more, or not yet: open again, with what the run said when there is one that failed. */
export function withReturned(
  source: string,
  entry: CheckListEntry,
  said: string | null,
  vocabulary: DocumentVocabulary,
): string {
  const lines = source.split('\n');
  const dropped = new RegExp(
    `^\\s+(?:${[
      labelsOf(vocabulary, 'returned'),
      ...(said === null
        ? []
        : vocabulary.labels.verified.map((word) => RegExp.escape(word))),
    ].join('|')})${LABEL_COLON}`,
    'u',
  );
  const [first = '', ...rest] = entry.block;
  lines.splice(
    entry.item.line - 1,
    entry.block.length,
    said === null ? first : first.replace('[x]', '[ ]'),
    ...rest.filter((line) => !dropped.test(line)),
    ...(said === null ? [] : [`  ${label(vocabulary, 'returned')}: ${said}`]),
  );
  return lines.join('\n');
}

/** What one entry of the list is called in an answer: `a3 of <task>`. */
export const describeEntry = ({
  task,
  taskItem,
}: Pick<CheckListEntry, 'task' | 'taskItem'>) =>
  `${taskItem === null ? '' : `${taskItem} of `}${task}`;

export const ReturnedCheckSchema = z.strictObject({
  /** The session that wrote the code, to which the check goes back; `null` when the list does not say. */
  session: z.string().nullable(),
  task: z.string(),
  item: z.string().nullable(),
  text: z.string(),
  said: z.string(),
});
export type ReturnedCheck = z.infer<typeof ReturnedCheckSchema>;
