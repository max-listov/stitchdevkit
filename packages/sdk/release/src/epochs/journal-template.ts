import { z } from 'zod';
import { EpochCliError } from './cli-error.ts';

/** The project's journal template, laid down by `epoch init`; `open` fills it in. */
export const JOURNAL_TEMPLATE_FILE = 'docs/epochs/_template-journal.md';

/** The only names a template may use, written `{{name}}`. */
const JournalPlaceholderSchema = z.enum([
  'epochId',
  'subject',
  'date',
  'startedAt',
  'releaseSha',
  'releaseActivatedAt',
  'auditNotBefore',
  'cadence',
  'scope',
  'previousEpochId',
  'openedBy',
]);
export type JournalPlaceholder = z.infer<typeof JournalPlaceholderSchema>;
export const JOURNAL_PLACEHOLDER_NAMES: readonly JournalPlaceholder[] =
  JournalPlaceholderSchema.options;

const PLACEHOLDER = /\{\{([A-Za-z]+)\}\}/g;

/**
 * Substitute every `{{name}}`; a name outside the list is refused, so a typo in a
 * template cannot reach a journal as literal braces. Whether the result is a valid
 * journal is the parser's question, asked by the caller.
 */
export function renderJournalTemplate(
  template: string,
  values: Readonly<Record<JournalPlaceholder, string>>,
): string {
  return template.replaceAll(PLACEHOLDER, (_match, name: string) => {
    const known = JournalPlaceholderSchema.safeParse(name);
    if (!known.success)
      throw new EpochCliError(
        `${JOURNAL_TEMPLATE_FILE} uses {{${name}}}; the placeholders are ${JOURNAL_PLACEHOLDER_NAMES.join(', ')}`,
      );
    return values[known.data];
  });
}
