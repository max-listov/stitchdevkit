import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  directoryProblems,
  type EpochJournal,
  type EpochProblem,
  type EpochProblemCode,
  isActiveJournal,
} from '../../src/epoch-journal.ts';
import { readEpochJournals } from '../../src/epoch-journal-fs.ts';
import { statOrNull } from '../../src/fs-presence.ts';
import { BACKLOG_STAGES, parseBacklogReference } from './backlog-reference.ts';
import {
  type EpochParticipantRule,
  inspectEpochJournalParticipants,
} from './epoch-participants.ts';
import { epochJournalVocabulary } from './epoch-vocabulary.ts';
import { readPassport } from './passport.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';

/**
 * Conformance of a repository's epoch journals.
 *
 * The grammar of a journal belongs to the parser in `stitchdevkit`; this
 * module adds the one rule the parser cannot know, because it needs the
 * repository around the journal: a finding in a slice names a task that exists.
 *
 * The convention is read off the journals that were written by hand. A finding
 * names its task by file name, usually in backticks after a label (`Task: \`2026-09-29-x.md\``),
 * and hands work to another repository as `owner/repo:<file>`. So the rule is
 * about tokens, not about layout: every token inside an active journal's slice
 * that is a task file name must resolve in the backlog or be a document under `docs`. A task in another
 * repository cannot be resolved from here and is counted as unverified rather
 * than assumed present; a reference carrying a stage (`inbox/…`) is refused by
 * the same grammar every other backlog reference obeys.
 */

export const DEFAULT_EPOCHS_DIRECTORY = 'docs/epochs';
export const DEFAULT_BACKLOG_ROOTS = ['docs/backlog'];
const DOCUMENTS_DIRECTORY = 'docs';

type EpochFindingRule =
  | EpochProblemCode
  | EpochParticipantRule
  | 'finding-task-missing'
  | 'finding-reference-refused'
  | 'vocabulary-undeclared';

interface EpochFinding {
  file: string;
  line: number | null;
  rule: EpochFindingRule;
  message: string;
}

interface EpochConformanceReport {
  journals: number;
  active: string[];
  findings: EpochFinding[];
  /** Task references this lane could not resolve: they name another repository. */
  foreignReferences: number;
  /** Set when no backlog stage directory exists, so no reference could be resolved. */
  backlogMissing: boolean;
}

interface EpochConformanceOptions {
  root: string;
  epochsDirectory?: string;
  backlogRoots?: readonly string[];
}

/**
 * A token that may be a document name. The class holds the characters a file
 * name and an `owner/repo:` key are made of, so prose in any other script
 * splits the text into tokens by itself and no word boundary is needed.
 */
const DOCUMENT_TOKEN = /[A-Za-z0-9_.][A-Za-z0-9_./:@-]*\.md/g;
const DATED_NAME = /(?:^|[/:])\d{4}-\d{2}-\d{2}-[^/:]+\.md$/;

async function isDirectory(path: string): Promise<boolean> {
  return (await statOrNull(path))?.isDirectory() === true;
}

/** Every Markdown file name under the repository's `docs`: a dated name found there is a document, not a missing task. */
async function documentNames(root: string): Promise<Set<string>> {
  const names = new Set<string>();
  if (!(await isDirectory(join(root, DOCUMENTS_DIRECTORY)))) return names;
  for (const entry of await readdir(join(root, DOCUMENTS_DIRECTORY), { recursive: true }))
    if (entry.endsWith('.md')) names.add(basename(entry));
  return names;
}

/** Every task file name in every stage of every backlog root. */
async function taskNames(
  root: string,
  backlogRoots: readonly string[],
): Promise<{ names: Set<string>; present: boolean }> {
  const names = new Set<string>();
  let present = false;
  for (const backlogRoot of backlogRoots) {
    for (const stage of BACKLOG_STAGES) {
      const directory = join(root, backlogRoot, stage);
      if (!(await isDirectory(directory))) continue;
      present = true;
      for (const entry of await readdir(directory)) names.add(entry);
    }
  }
  return { names, present };
}

function problemFinding(problem: EpochProblem): EpochFinding {
  return {
    file: problem.file,
    line: problem.line,
    rule: problem.code,
    message: problem.message,
  };
}

interface ReferenceCheck {
  findings: EpochFinding[];
  foreign: number;
}

/** Check every task reference in the slices of one active journal. */
function checkReferences(
  journal: EpochJournal,
  tasks: ReadonlySet<string> | null,
  documents: ReadonlySet<string>,
): ReferenceCheck {
  const findings: EpochFinding[] = [];
  let foreign = 0;
  for (const slice of journal.slices) {
    for (const { line, text } of slice.body) {
      for (const [token] of text.matchAll(DOCUMENT_TOKEN)) {
        if (!DATED_NAME.test(token)) continue;
        const parsed = parseBacklogReference(token);
        if (!parsed.ok) {
          findings.push({
            file: journal.file,
            line,
            rule: 'finding-reference-refused',
            message: `Slice ${slice.n}: ${token} — ${parsed.refusal.hint}`,
          });
        } else if (parsed.reference.kind === 'foreign-task') {
          foreign += 1;
        } else if (
          parsed.reference.kind === 'task' &&
          tasks &&
          !tasks.has(parsed.reference.name) &&
          !documents.has(parsed.reference.name)
        ) {
          findings.push({
            file: journal.file,
            line,
            rule: 'finding-task-missing',
            message: `Slice ${slice.n} names ${parsed.reference.name}, which exists in no backlog stage and no document under ${DOCUMENTS_DIRECTORY}`,
          });
        }
      }
    }
  }
  return { findings, foreign };
}

export async function inspectEpochJournals(
  options: EpochConformanceOptions,
): Promise<EpochConformanceReport> {
  const directory = join(
    options.root,
    options.epochsDirectory ?? DEFAULT_EPOCHS_DIRECTORY,
  );
  if (!(await isDirectory(directory))) {
    return {
      journals: 0,
      active: [],
      findings: [],
      foreignReferences: 0,
      backlogMissing: false,
    };
  }
  const words = await epochJournalVocabulary(options.root, directory);
  if ('refusal' in words)
    return {
      journals: 0,
      active: [],
      findings: [
        {
          file: directory,
          line: null,
          rule: 'vocabulary-undeclared',
          message: words.refusal,
        },
      ],
      foreignReferences: 0,
      backlogMissing: false,
    };
  const journals =
    'vocabulary' in words ? await readEpochJournals(directory, words.vocabulary) : [];
  const backlog = await taskNames(
    options.root,
    options.backlogRoots ?? DEFAULT_BACKLOG_ROOTS,
  );
  const documents = await documentNames(options.root);
  for (const journal of journals) documents.add(journal.file);
  const passport = await readPassport(options.root);
  const findings = [
    ...journals.flatMap((journal) => journal.problems),
    ...directoryProblems(journals),
  ].map(problemFinding);
  for (const journal of journals) {
    findings.push(
      ...inspectEpochJournalParticipants({
        journal,
        policy: passport === null ? undefined : declaredRepositoryPolicy(passport),
        since: passport?.rules?.epochParticipantSince,
        sessionNameSince: passport?.rules?.participantSessionNameSince,
        modelRequiredSince: passport?.rules?.participantModelRequiredSince,
        projectSince: passport?.rules?.participantProjectSince,
      }),
    );
  }
  let foreignReferences = 0;
  const active = journals.filter(isActiveJournal);
  for (const journal of active) {
    const check = checkReferences(
      journal,
      backlog.present ? backlog.names : null,
      documents,
    );
    findings.push(...check.findings);
    foreignReferences += check.foreign;
  }
  return {
    journals: journals.length,
    active: active.map((journal) => journal.file),
    findings,
    foreignReferences,
    backlogMissing: !backlog.present,
  };
}

export function describeEpochConformance(report: EpochConformanceReport): string {
  const lines = report.findings.map(
    (finding) =>
      `${finding.file}${finding.line === null ? '' : `:${finding.line}`}  ${finding.rule}  ${finding.message}`,
  );
  const notes: string[] = [];
  if (report.backlogMissing && report.journals > 0) {
    notes.push('no backlog stage directory found: task references were not resolved');
  }
  if (report.foreignReferences > 0) {
    notes.push(
      `${report.foreignReferences} task reference(s) name another repository and were not resolved`,
    );
  }
  const verdict =
    report.findings.length === 0
      ? `epochs: ${report.journals} journal(s), ${report.active.length} active, no findings`
      : `epochs: ${report.findings.length} finding(s) in ${report.journals} journal(s)`;
  return [...lines, ...notes, verdict].join('\n');
}
