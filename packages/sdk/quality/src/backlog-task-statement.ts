import type { BacklogFinding } from './backlog-contract-schema.ts';
import { readTaskCard } from './task-card.ts';
import {
  isReplacedTaskField,
  STATED_TASK_FIELDS,
  TASK_DESCRIPTION_LIMIT,
} from './task-header-fields.ts';

const MEANING: Readonly<Record<(typeof STATED_TASK_FIELDS)[number], string>> = {
  title: 'title says what to do',
  description:
    'description says in plain words why the task is there and what is left of it',
};

/** The words alone: two sentences that differ in case, spaces or the last stop say the same. */
function words(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?…;:,]+$/u, '');
}

function lineOf(text: string, field: string): number {
  const at = text.split('\n').findIndex((line) => line.startsWith(`${field}:`));
  return at < 0 ? 1 : at + 1;
}

/**
 * The code or the path a description names, or `null`: a span in backticks, or a word with a slash
 * that is anchored (`./`, `../`, `~/`, `/dir/`) or ends in a file extension. A slash between two
 * plain words (`and/or`) and an address of a site are neither.
 */
function codeNamedIn(description: string): string | null {
  const span = /`[^`]+`/u.exec(description)?.[0];
  if (span !== undefined) return span;
  for (const token of description.split(/[\s"'«»„“”()[\],;]+/u)) {
    const word = token.replace(/[.:!?]+$/u, '');
    if (!word.includes('/') || word.includes('://')) continue;
    if (/^(?:\.{1,2}|~)\/|^\/[^/]+\//u.test(word)) return word;
    if (/\/[^/]*\.[a-z][a-z0-9]{0,5}$/iu.test(word)) return word;
  }
  return null;
}

/**
 * What a live task says about itself: the title and one description, and none of the fields that
 * said a part of it. A task that lacks one of the two is one finding, however much of its header has
 * to be rewritten, so the findings count the tasks.
 */
export function inspectTaskStatement(file: string, text: string): BacklogFinding[] {
  const card = readTaskCard({ file, text, vocabulary: null });
  /* A header nobody can read is reported by the check that reads it. */
  if (card.errors.some(({ field }) => field === null)) return [];
  const finding = (
    token: string,
    line: number,
    reason: BacklogFinding['reason'],
    hint: string,
  ): BacklogFinding => ({ file, line, token, reason, hint, repairable: false });

  const replaced = Object.keys(card.header).filter(isReplacedTaskField);
  const missing = STATED_TASK_FIELDS.filter((field) => {
    const value = card.header[field];
    return value === undefined || value === null || String(value).trim() === '';
  });
  if (missing.length > 0)
    return [
      finding(
        missing.join(', '),
        1,
        'missing-task-statement',
        [
          missing.map((field) => MEANING[field]).join('; '),
          ...(replaced.length > 0
            ? [
                `write it anew from ${replaced.join(', ')} and the text, then remove ${replaced.join(', ')}`,
              ]
            : []),
        ].join('; '),
      ),
    ];

  const findings = replaced.map((field) =>
    finding(
      field,
      lineOf(text, field),
      'replaced-task-field',
      `an open task has no ${field}: ${MEANING.description}. Add there what it does not say yet, then remove the line`,
    ),
  );
  const description = card.description ?? '';
  const told = (reason: BacklogFinding['reason'], hint: string) =>
    findings.push(finding('description', lineOf(text, 'description'), reason, hint));
  const length = [...description].length;
  if (length > TASK_DESCRIPTION_LIMIT)
    told(
      'task-description-too-long',
      `description has ${length} characters, the limit is ${TASK_DESCRIPTION_LIMIT}: a list shows it under the title. The details go to the text of the task`,
    );
  if (words(description) === words(card.title))
    told(
      'task-description-repeats-title',
      `description repeats the title word for word. ${MEANING.description}`,
    );
  const code = codeNamedIn(description);
  if (code !== null)
    told(
      'task-description-names-code',
      `description names ${code}: it is read in a list by someone who does not know the code. Say what it means in plain words; names of files and code go to the text of the task`,
    );
  return findings;
}
