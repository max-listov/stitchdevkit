import type { BacklogFinding } from './backlog-contract-schema.ts';
import { type DocumentVocabulary, labelWithColon } from './document-vocabulary.ts';
import { namedTaskItems } from './task-text.ts';

/** `done` was refused because something of the task is not finished. */
export class TaskNotFinishedError extends Error {
  override readonly name = 'TaskNotFinishedError';
}

/**
 * Every open item and open step of a task, whatever section it stands in. A repository chooses from when the
 * form of its tasks is checked; that a task with open work is not done is no rule of a repository.
 */
export function openWork(
  file: string,
  source: string,
  vocabulary: DocumentVocabulary,
): BacklogFinding[] {
  const hint = `tick it with its evidence, or write it without a box as \`- ${labelWithColon(vocabulary, 'moved')} <what> → <task>.md\` or \`- ${labelWithColon(vocabulary, 'rejected')} <what> — <reason>\``;
  return namedTaskItems(source, vocabulary).flatMap(({ id, state, text, line, steps }) =>
    [
      ...(state === 'open' ? [{ line, token: `${id} ${text}` }] : []),
      ...(state === 'open' || state === 'done'
        ? steps
            .filter(({ done }) => !done)
            .map((step) => ({ line: step.line, token: `${id}, step: ${step.text}` }))
        : []),
    ].map((open) => ({
      file,
      ...open,
      reason: 'open-box-in-closed-record' as const,
      hint,
      repairable: false,
    })),
  );
}
