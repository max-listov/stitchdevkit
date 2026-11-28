import type { BacklogFinding } from './backlog-contract-schema.ts';
import { inspectHeaderVocabulary } from './backlog-header-vocabulary.ts';
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_REPLACEMENTS,
  TaskPrioritySchema,
} from './task-priority.ts';

const WORDS = TASK_PRIORITIES.join(', ');

/**
 * A `priority` outside the vocabulary, with the replacement when one is known.
 *
 * An open task is refused, because it can still be corrected and a board reads
 * it today. A closed record is named rather than refused and never rewritten:
 * nobody sorts the archive, and history keeps the word it was written with.
 */
export function inspectPriority(input: {
  file: string;
  text: string;
  closedRecord: boolean;
}): {
  finding: BacklogFinding | null;
  /** Zero-based index into the document's lines, and what that line becomes. */
  repair: { index: number; line: string } | null;
} {
  const read = inspectHeaderVocabulary({
    text: input.text,
    field: 'priority',
    vocabulary: TaskPrioritySchema,
    replacements: TASK_PRIORITY_REPLACEMENTS,
  });
  if (read.state !== 'outside') return { finding: null, repair: null };
  const repair = input.closedRecord ? null : read.repair;
  return {
    finding: {
      file: input.file,
      line: read.line,
      token: read.token,
      reason: 'priority-outside-vocabulary',
      hint: input.closedRecord
        ? `priority ${read.token} is not ${WORDS}; this record is closed, so it is named rather than refused and keeps the word it was written with`
        : read.replacement !== undefined
          ? `priority ${read.token} is not ${WORDS}; it means ${read.replacement} — write \`priority: ${read.replacement}\`${repair === null ? ' by hand, preserving the YAML structure' : ', which `--write` does'}`
          : `priority ${read.token} is not ${WORDS}, and it has no known meaning in that vocabulary, so nothing is guessed: choose one of the three`,
      repairable: repair !== null,
    },
    repair,
  };
}
