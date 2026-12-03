import path from 'node:path';
import {
  type DocumentVocabulary,
  declaredVocabulary,
  READY_VOCABULARY_NAMES,
  vocabularyDeclarationLine,
} from '../../../quality/src/document-vocabulary.ts';
import { epochJournalVocabulary } from '../../../quality/src/epoch-vocabulary.ts';
import { readPassport } from '../../../quality/src/passport.ts';
import {
  type ActiveEpochJournal,
  directoryProblems,
  type EpochJournal,
  type EpochProblem,
  isActiveJournal,
} from '../../../src/epoch-journal.ts';
import { readEpochJournals } from '../../../src/epoch-journal-fs.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  describeBaselineIdentityMismatch,
  type EpochBaseline,
  formatEpochSubjectIdentity,
} from './baseline-contract.ts';
import { EpochCliError } from './cli-error.ts';

/** Where a project keeps its epoch journals. */
export const EPOCH_JOURNAL_DIRECTORY = 'docs/epochs';

/**
 * The vocabulary a journal written into this project is read in: the one its passport declares.
 * Opening an epoch writes a journal, so it owes the declaration even before the first journal exists.
 */
export async function projectJournalVocabulary(
  projectRoot: string,
): Promise<DocumentVocabulary> {
  const declared = declaredVocabulary(
    (await readPassport(projectRoot))?.rules?.vocabulary,
  );
  if (declared !== null) return declared;
  throw new EpochCliError(
    `vocabulary-undeclared: epoch journals are read in the vocabulary .passport.json declares, and it declares none; declare ${READY_VOCABULARY_NAMES.map((name) => vocabularyDeclarationLine(name)).join(' or ')}, or an object of labels`,
  );
}

export async function loadEpochJournals(projectRoot: string): Promise<EpochJournal[]> {
  const directory = path.join(projectRoot, EPOCH_JOURNAL_DIRECTORY);
  try {
    const words = await epochJournalVocabulary(projectRoot, directory);
    if ('refusal' in words) throw new EpochCliError(words.refusal);
    return 'vocabulary' in words
      ? await readEpochJournals(directory, words.vocabulary)
      : [];
  } catch (cause) {
    if (cause instanceof EpochCliError) throw cause;
    throw new EpochCliError(
      `${EPOCH_JOURNAL_DIRECTORY} cannot be read; lay the templates down with: epoch init`,
      undefined,
      { cause },
    );
  }
}

export function describeProblems(problems: readonly EpochProblem[]): string {
  return problems
    .map(
      (problem) =>
        `${problem.file}${problem.line === null ? '' : `:${problem.line}`}: ${problem.message}`,
    )
    .join('\n');
}

/**
 * The one active journal, readable and consistent, or a refusal that says what to fix.
 *
 * With several subjects active `subject` picks one; an audit never guesses which epoch
 * it is about.
 */
export function activeJournalOf(
  journals: readonly EpochJournal[],
  subject?: string,
): ActiveEpochJournal {
  const active = journals
    .filter(isActiveJournal)
    .filter((journal) => subject === undefined || journal.header.subject === subject);
  const [journal, ...others] = active;
  if (!journal)
    throw new EpochCliError(
      `no active epoch journal${subject ? ` for ${subject}` : ''} in ${EPOCH_JOURNAL_DIRECTORY}; open one with: epoch open`,
    );
  if (others.length > 0)
    throw new EpochCliError(
      `several subjects have an active epoch (${active.map((entry) => entry.header.subject).join(', ')}); pass --subject`,
    );
  const problems = [...directoryProblems(journals), ...journal.problems].filter(
    (problem) => problem.file === journal.file,
  );
  if (problems.length > 0) throw new EpochCliError(describeProblems(problems));
  return journal;
}

export interface BaselineMismatch {
  field: string;
  journal: string;
  host: string;
}

const NONE_RECORDED = 'none recorded';

function sameInstant(left: string, right: string): boolean {
  return Date.parse(left) === Date.parse(right);
}

/**
 * Journal header against the host's baseline, field by field.
 *
 * Instants compare as instants (a journal writes whole seconds), the journal's release
 * id is an abbreviation of the baseline's, and a field one side lacks is a difference.
 */
export function compareJournalToBaseline(
  journal: ActiveEpochJournal,
  baseline: EpochBaseline | null,
  expectedSubject?: ReleaseObservationIdentity,
): BaselineMismatch[] {
  const { header } = journal;
  if (!baseline)
    return [{ field: 'baseline', journal: header.epochId, host: NONE_RECORDED }];
  const mismatches: BaselineMismatch[] = [];
  const differ = (field: string, journalValue: string, hostValue: string | undefined) =>
    mismatches.push({ field, journal: journalValue, host: hostValue ?? NONE_RECORDED });
  if (
    expectedSubject !== undefined &&
    describeBaselineIdentityMismatch(baseline, expectedSubject) !== null
  )
    differ(
      'subject',
      formatEpochSubjectIdentity(expectedSubject),
      formatEpochSubjectIdentity(baseline.subject),
    );
  if (header.epochId !== baseline.epochId)
    differ('epochId', header.epochId, baseline.epochId);
  if (!sameInstant(header.startedAt, baseline.startedAt))
    differ('startedAt', header.startedAt, baseline.startedAt);
  if (!baseline.releaseSha.startsWith(header.releaseSha))
    differ('releaseSha', header.releaseSha, baseline.releaseSha);
  if (!sameInstant(header.auditNotBefore, baseline.auditNotBefore))
    differ('auditNotBefore', header.auditNotBefore, baseline.auditNotBefore);
  if (header.cadence !== baseline.cadence)
    differ('cadence', header.cadence, baseline.cadence);
  if (header.scope !== baseline.scope) differ('scope', header.scope, baseline.scope);
  return mismatches;
}

export function describeMismatch(mismatch: BaselineMismatch): string {
  return `${mismatch.field}: journal ${mismatch.journal}, host ${mismatch.host}`;
}
