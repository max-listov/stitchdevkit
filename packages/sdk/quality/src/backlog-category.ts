import type { BacklogFinding } from './backlog-contract-schema.ts';
import { inspectHeaderVocabulary } from './backlog-header-vocabulary.ts';
import {
  TASK_CATEGORIES,
  TASK_CATEGORY_REPLACEMENTS,
  TaskCategorySchema,
} from './task-category.ts';

const WORDS = TASK_CATEGORIES.join(', ');

/**
 * A present category of an open task uses the one vocabulary.
 *
 * Whether a task must carry one at all is a dated requirement like any other field
 * (`rules.requiredFields`), so it is answered there, with the threshold and its basis.
 */
export function inspectCategory(input: {
  file: string;
  text: string;
  closedRecord: boolean;
}): {
  finding: BacklogFinding | null;
  repair: { index: number; line: string } | null;
} {
  const clean = { finding: null, repair: null };
  if (input.closedRecord) return clean;
  const read = inspectHeaderVocabulary({
    text: input.text,
    field: 'category',
    vocabulary: TaskCategorySchema,
    replacements: TASK_CATEGORY_REPLACEMENTS,
  });
  if (read.state === 'valid') return clean;
  if (read.state === 'unreadable')
    return {
      finding: {
        file: input.file,
        line: 1,
        token: 'category',
        reason: 'category-header-unreadable',
        hint: 'A category is a top-level field in a YAML mapping; this header is not a mapping.',
        repairable: false,
      },
      repair: null,
    };
  if (read.state === 'absent') return clean;
  return {
    finding: {
      file: input.file,
      line: read.line,
      token: read.token,
      reason: 'category-outside-vocabulary',
      hint: `category must be one of ${WORDS}. ${
        read.replacement === undefined
          ? 'This value has no known replacement; choose a category, nothing is guessed.'
          : `${read.token} means ${read.replacement}; write category: ${read.replacement}${read.repair === null ? ' by hand, preserving the YAML structure.' : ', which --write does.'}`
      }`,
      repairable: read.repair !== null,
    },
    repair: read.repair,
  };
}
