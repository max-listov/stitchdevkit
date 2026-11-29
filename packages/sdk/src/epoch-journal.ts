import {
  type DocumentVocabulary,
  writtenLabel,
} from '../quality/src/document-vocabulary.ts';
import {
  type BodyLine,
  type EpochRelease,
  type EpochSlice,
  hasFinalRecord,
  proseLines,
  readReleases,
  readSlices,
} from './epoch-journal-body.ts';
import {
  type ActiveEpochHeader,
  cadenceDays,
  type EpochHeader,
  EpochHeaderSchema,
  epochJournalFileName,
  HEADER_FIELD_FORMS,
  readFrontmatter,
} from './epoch-journal-header.ts';

/**
 * An epoch journal read as data.
 *
 * A journal is a Markdown file written for people, and three machine readers
 * depend on it: the due check, the status command and the conformance lane.
 * They share this one parser. Two readers of one grammar agree on every journal
 * that was written to them and diverge on the first one that was not, so the
 * grammar lives here and nowhere else.
 *
 * What is strict and what is not follows from what a reader needs. An active
 * journal is strict throughout: its slice headings are the only place the time
 * of the last audit is recorded, so a heading that cannot be read is an error
 * that names the canonical form. It is never answered by falling back to the
 * epoch's start, because that turns "could not read" into a plausible number
 * and an alarm that rings every day forever. A closed journal is history: only
 * its header and its final record are validated, and it may keep the heading
 * forms of the time it was written.
 *
 * The words of the headings are the vocabulary the repository declares
 * (`rules.vocabulary`), passed in by the caller: the parser does no I/O.
 *
 * No pattern here uses a word boundary next to a label. A regex word
 * boundary is defined over ASCII word characters, so it never fires beside
 * a letter of another script and the pattern silently matches nothing;
 * whitespace lookaheads are used instead, and a test pins the rule at the source.
 */

/** The one form a slice heading takes in a vocabulary, quoted in every refusal. */
export function canonicalSliceHeading(vocabulary: DocumentVocabulary): string {
  return `### ${writtenLabel(vocabulary, 'slice')} N — <name>, \`YYYY-MM-DDTHH:MM:SSZ\``;
}

/** The final record a closed journal ends with, as the vocabulary writes it. */
function finalRecordHeadings(vocabulary: DocumentVocabulary): string {
  return vocabulary.labels.epochSummary.map((label) => `\`## ${label}\``).join(' or ');
}

const MS_PER_DAY = 86_400_000;

export type EpochProblemCode =
  | 'no-frontmatter'
  | 'duplicate-header-field'
  | 'header-field'
  | 'file-name'
  | 'slice-heading-unreadable'
  | 'slice-number'
  | 'slice-time-order'
  | 'slice-before-start'
  | 'release-row'
  | 'final-record-missing'
  | 'final-record-in-active'
  | 'several-active';

export interface EpochProblem {
  file: string;
  /** 1-based line, or null for a problem that belongs to the whole file or directory. */
  line: number | null;
  code: EpochProblemCode;
  message: string;
}

export interface EpochJournal {
  file: string;
  /** Null when the header is absent or invalid; `problems` says which. */
  header: EpochHeader | null;
  /** Raw YAML frontmatter between `---` fences, or null when no frontmatter exists. */
  frontmatter: string | null;
  releases: EpochRelease[];
  slices: EpochSlice[];
  finalRecord: boolean;
  problems: EpochProblem[];
}

export type ActiveEpochJournal = EpochJournal & { header: ActiveEpochHeader };

export function isActiveJournal(journal: EpochJournal): journal is ActiveEpochJournal {
  return journal.header?.status === 'active';
}

function headerProblems(
  file: string,
  fields: Record<string, string>,
  duplicateKeys: readonly string[],
): { header: EpochHeader | null; problems: EpochProblem[] } {
  const problems: EpochProblem[] = duplicateKeys.map((key) => ({
    file,
    line: null,
    code: 'duplicate-header-field',
    message: `Header field \`${key}\` is written twice; a reader keeps the last and hides the other`,
  }));
  const parsed = EpochHeaderSchema.safeParse(fields);
  if (parsed.success) return { header: parsed.data, problems };
  for (const issue of parsed.error.issues) {
    const field = String(issue.path[0] ?? 'status');
    const form = HEADER_FIELD_FORMS[field];
    problems.push({
      file,
      line: null,
      code: 'header-field',
      message: `Header field \`${field}\` is missing or malformed${form ? `; the form is ${form}` : ''} (${issue.message})`,
    });
  }
  return { header: null, problems };
}

function activeProblems(
  file: string,
  header: ActiveEpochHeader,
  vocabulary: DocumentVocabulary,
  parts: {
    slices: readonly EpochSlice[];
    unreadableSlices: readonly BodyLine[];
    unreadableReleases: readonly BodyLine[];
    finalRecord: boolean;
  },
): EpochProblem[] {
  const problems: EpochProblem[] = [];
  for (const entry of parts.unreadableSlices) {
    problems.push({
      file,
      line: entry.line,
      code: 'slice-heading-unreadable',
      message: `Slice heading "${entry.text.trim()}" cannot be read; the canonical form is ${canonicalSliceHeading(vocabulary)}`,
    });
  }
  for (const entry of parts.unreadableReleases) {
    problems.push({
      file,
      line: entry.line,
      code: 'release-row',
      message:
        'Release row has no readable activation: write the instant in backticks (`YYYY-MM-DDTHH:MM:SSZ`) or — when it was never activated',
    });
  }
  const started = Date.parse(header.startedAt);
  let previous: EpochSlice | null = null;
  for (const [index, slice] of parts.slices.entries()) {
    if (slice.n !== index + 1) {
      problems.push({
        file,
        line: slice.line,
        code: 'slice-number',
        message: `Slice numbered ${slice.n} stands at position ${index + 1}; slices are numbered 1, 2, 3 in the order written`,
      });
    }
    if (Date.parse(slice.at) < started) {
      problems.push({
        file,
        line: slice.line,
        code: 'slice-before-start',
        message: `Slice ${slice.n} is stamped ${slice.at}, before the epoch started at ${header.startedAt}`,
      });
    }
    if (previous && Date.parse(slice.at) <= Date.parse(previous.at)) {
      problems.push({
        file,
        line: slice.line,
        code: 'slice-time-order',
        message: `Slice ${slice.n} (${slice.at}) is not later than slice ${previous.n} (${previous.at})`,
      });
    }
    previous = slice;
  }
  if (parts.finalRecord) {
    problems.push({
      file,
      line: null,
      code: 'final-record-in-active',
      message:
        'An active journal carries a final record; the epoch is over, so its status is closed',
    });
  }
  return problems;
}

/**
 * Read one journal in the words of `vocabulary`. `file` is only a label carried into
 * problems: the parser does no I/O, so it runs on a node compiled without a checkout and
 * in a test with a string.
 */
export function parseEpochJournal(
  text: string,
  file: string,
  vocabulary: DocumentVocabulary,
): EpochJournal {
  const lines = text.split(/\r?\n/);
  const frontmatter = readFrontmatter(lines);
  if (!frontmatter) {
    return {
      file,
      header: null,
      frontmatter: null,
      releases: [],
      slices: [],
      finalRecord: false,
      problems: [
        {
          file,
          line: 1,
          code: 'no-frontmatter',
          message:
            'The journal does not begin with a --- frontmatter block carrying its epoch header',
        },
      ],
    };
  }
  const { header, problems } = headerProblems(
    file,
    frontmatter.fields,
    frontmatter.duplicateKeys,
  );
  const prose = proseLines(lines, frontmatter.bodyStart);
  const { slices, unreadable: unreadableSlices } = readSlices(prose, vocabulary);
  const { releases, unreadable: unreadableReleases } = readReleases(prose, vocabulary);
  const finalRecord = hasFinalRecord(prose, vocabulary);

  if (header) {
    const expected = epochJournalFileName(header.epochId);
    if (file.split('/').pop() !== expected) {
      problems.push({
        file,
        line: null,
        code: 'file-name',
        message: `A journal for ${header.epochId} is named ${expected}`,
      });
    }
    if (header.status === 'active') {
      problems.push(
        ...activeProblems(file, header, vocabulary, {
          slices,
          unreadableSlices,
          unreadableReleases,
          finalRecord,
        }),
      );
    } else if (!finalRecord) {
      problems.push({
        file,
        line: null,
        code: 'final-record-missing',
        message: `A closed journal ends with a final record: a ${finalRecordHeadings(vocabulary)} section`,
      });
    }
  }
  return {
    file,
    header,
    frontmatter: frontmatter.raw,
    releases,
    slices,
    finalRecord,
    problems,
  };
}

/** The instant of the newest slice, or null when none has been written. */
export function lastSliceAt(journal: EpochJournal): Date | null {
  const times = journal.slices.map((slice) => Date.parse(slice.at));
  return times.length === 0 ? null : new Date(Math.max(...times));
}

/**
 * When the next slice is due: one cadence after the last slice, or after the
 * epoch's start while there is none, and never before `auditNotBefore`, the
 * floor under an unscheduled slice.
 */
export function epochDueAt(journal: ActiveEpochJournal): Date {
  const { header } = journal;
  const basis = lastSliceAt(journal) ?? new Date(header.startedAt);
  const scheduled = basis.getTime() + cadenceDays(header.cadence) * MS_PER_DAY;
  return new Date(Math.max(scheduled, Date.parse(header.auditNotBefore)));
}

export function isSliceDue(journal: ActiveEpochJournal, now: Date): boolean {
  return now.getTime() >= epochDueAt(journal).getTime();
}

/** What every due answer, the repository command and the alarm alike, says about one active epoch. */
export interface EpochDueEntry {
  file: string;
  epochId: string;
  subject: string;
  cadence: string;
  due: boolean;
  dueAt: string;
  /** What the due time was counted from. */
  basis: 'last-slice' | 'epoch-start';
  lastSliceAt: string | null;
  slices: number;
  auditNotBefore: string;
}

/** The one due answer: `due` commands exit with this status when a slice is due. */
export const EPOCH_DUE_EXIT_CODE = 10;

export function epochDueEntry(journal: ActiveEpochJournal, now: Date): EpochDueEntry {
  const last = lastSliceAt(journal);
  return {
    file: journal.file,
    epochId: journal.header.epochId,
    subject: journal.header.subject,
    cadence: journal.header.cadence,
    due: isSliceDue(journal, now),
    dueAt: epochDueAt(journal).toISOString(),
    basis: last ? 'last-slice' : 'epoch-start',
    lastSliceAt: last?.toISOString() ?? null,
    slices: journal.slices.length,
    auditNotBefore: journal.header.auditNotBefore,
  };
}

/**
 * Directory-level problems: a subject has exactly one active epoch. Two would
 * make "the current epoch" a guess, and none cannot be told from "not yet
 * opened", so the caller decides what an absence means.
 */
export function directoryProblems(journals: readonly EpochJournal[]): EpochProblem[] {
  const bySubject = new Map<string, ActiveEpochJournal[]>();
  for (const journal of journals) {
    if (!isActiveJournal(journal)) continue;
    const group = bySubject.get(journal.header.subject) ?? [];
    group.push(journal);
    bySubject.set(journal.header.subject, group);
  }
  const problems: EpochProblem[] = [];
  for (const [subject, group] of bySubject) {
    if (group.length < 2) continue;
    const names = group.map((journal) => journal.file).join(', ');
    for (const journal of group) {
      problems.push({
        file: journal.file,
        line: null,
        code: 'several-active',
        message: `Subject ${subject} has ${group.length} active journals (${names}); exactly one may be active`,
      });
    }
  }
  return problems;
}
