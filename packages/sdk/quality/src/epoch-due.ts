import { join } from 'node:path';
import {
  directoryProblems,
  EPOCH_DUE_EXIT_CODE,
  type EpochDueEntry,
  epochDueEntry,
  isActiveJournal,
} from '../../src/epoch-journal.ts';
import { readEpochJournals } from '../../src/epoch-journal-fs.ts';
import { DEFAULT_EPOCHS_DIRECTORY } from './epoch-conformance.ts';
import { epochJournalVocabulary } from './epoch-vocabulary.ts';

/**
 * Whether an epoch's next slice is due: the question an alarm asks daily.
 *
 * The answer is computed from the journal alone, by the same function every
 * other reader of the cadence uses, so the alarm cannot disagree with the
 * status command. The three outcomes have three exit codes because the caller
 * is a timer that must tell "nothing to do" from "send the reminder" from "the
 * journal is unreadable, say so loudly": a format error is never folded into
 * either of the other two.
 */

const DUE_EXIT: Readonly<Record<'notDue' | 'due' | 'formatError', number>> = {
  notDue: 0,
  due: EPOCH_DUE_EXIT_CODE,
  formatError: 2,
};
const EPOCH_DUE_SCHEMA = 'epoch-due/v1';

type EpochDueStatus =
  | { ok: true; now: string; due: boolean; epochs: EpochDueEntry[] }
  | { ok: false; now: string; errors: string[] };

/**
 * Read the active epochs of a repository and say whether any slice is due.
 * Only what the due answer depends on can fail it: the active journals and the
 * one-active-per-subject rule. A closed journal in an older form does not.
 */
export async function inspectEpochDue(options: {
  root: string;
  epochsDirectory?: string;
  now: Date;
}): Promise<EpochDueStatus> {
  const now = options.now.toISOString();
  const directory = join(
    options.root,
    options.epochsDirectory ?? DEFAULT_EPOCHS_DIRECTORY,
  );
  const words = await epochJournalVocabulary(options.root, directory);
  if ('refusal' in words) return { ok: false, now, errors: [words.refusal] };
  const journals =
    'vocabulary' in words ? await readEpochJournals(directory, words.vocabulary) : [];
  const active = journals.filter(isActiveJournal);
  const errors = [
    ...journals
      .filter((journal) => journal.header?.status !== 'closed')
      .flatMap((journal) => journal.problems),
    ...directoryProblems(journals),
  ].map(
    (problem) =>
      `${problem.file}${problem.line === null ? '' : `:${problem.line}`} ${problem.code}: ${problem.message}`,
  );
  if (active.length === 0 && errors.length === 0) {
    errors.push(`no active epoch journal in ${directory}`);
  }
  if (errors.length > 0) return { ok: false, now, errors };
  const epochs = active.map((journal) => epochDueEntry(journal, options.now));
  return { ok: true, now, due: epochs.some((epoch) => epoch.due), epochs };
}

export function dueExitCode(status: EpochDueStatus): number {
  if (!status.ok) return DUE_EXIT.formatError;
  return status.due ? DUE_EXIT.due : DUE_EXIT.notDue;
}

export function describeEpochDue(status: EpochDueStatus): string {
  return JSON.stringify({ schema: EPOCH_DUE_SCHEMA, ...status }, null, 2);
}
