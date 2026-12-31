import path from 'node:path';
import { frontmatterHeader } from '../../src/frontmatter.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { fieldOf, instantOf, precedes } from './backlog-contract-corpus.ts';
import { readMarkdownTargets } from './document-media-files.ts';
import {
  DOCUMENT_STATUS_SINCE,
  DOCUMENT_STATUSES,
  DOCUMENT_TYPE_FOLDERS,
  type DocumentStatusFinding,
  type DocumentStatusReport,
  type DocumentType,
  DocumentTypeSchema,
  PLAN_FIELD,
  RESEARCH_PLAN_SINCE,
  SUPERSEDED_BY_FIELD,
} from './document-status-schema.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { gitQuery } from './git-query.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { resolveDocumentationRoots } from './repository-layout.ts';
import { DEFAULT_DOCUMENTATION_ROOTS } from './repository-layout-schema.ts';
import { decodeNullSeparated } from './repository-text.ts';
import { researchPlanFindings } from './research-plan.ts';

const GIT_NAMES_MAX_BYTES = 32 * 1024 * 1024;

interface Place {
  readonly type: DocumentType;
  /** The folder of the type, from the root of the repository. */
  readonly folder: string;
  /** It lies in a folder of its own below that one. */
  readonly nested: boolean;
}

/** The type the place of a file asks for, or `null` outside the folders that have one. */
function placeOf(file: string, documentationRoots: readonly string[]): Place | null {
  if (path.basename(file).toLowerCase() === 'readme.md') return null;
  for (const root of documentationRoots)
    for (const type of DocumentTypeSchema.options) {
      const folder = path.posix.join(root, DOCUMENT_TYPE_FOLDERS[type]);
      if (file.startsWith(`${folder}/`))
        return { type, folder, nested: path.posix.dirname(file) !== folder };
    }
  return null;
}

/** The line a field stands on, and the first one for a field that is not there. */
function lineOf(text: string, field: string): number {
  const header = frontmatterHeader(text)?.split('\n') ?? [];
  return header.findIndex((line) => line.startsWith(`${field}:`)) + 2;
}

const either = (words: readonly string[]) =>
  words.length < 2
    ? words.join('')
    : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;

/** The documents a field names, written as one word, `[a, b]` or a list below the field. */
function namedDocuments(text: string, field: string): string[] {
  const lines = frontmatterHeader(text)?.split('\n') ?? [];
  const at = lines.findIndex((line) => line.startsWith(`${field}:`));
  if (at === -1) return [];
  const own = (lines[at] ?? '').slice(field.length + 1);
  const below = lines.slice(at + 1);
  const end = below.findIndex((line) => !/^\s*-\s/.test(line));
  const listed = below.slice(0, end === -1 ? below.length : end);
  return [
    ...own.replace(/^\s*\[|\]\s*$/g, '').split(','),
    ...listed.map((line) => line.replace(/^\s*-\s+/, '')),
  ]
    .map((name) => name.trim().replace(/^(["'])(.*)\1$/, '$2'))
    .filter((name) => name !== '');
}

async function supersededProblem(
  root: string,
  file: string,
  text: string,
  folder: string,
): Promise<string | null> {
  const names = namedDocuments(text, SUPERSEDED_BY_FIELD);
  if (names.length === 0)
    return `a superseded decision names the one in its place: ${SUPERSEDED_BY_FIELD}: <file>.md`;
  for (const name of names) {
    /* A decision of another repository cannot be looked up here. */
    if (/^[\w.-]+\/[\w.-]+:.+\.md$/.test(name)) continue;
    const target = path.posix.join(folder, path.posix.basename(name));
    if (target === file) return `${SUPERSEDED_BY_FIELD} names the document itself`;
    if (!name.endsWith('.md') || (await lstatOrNull(path.join(root, target))) === null)
      return `${SUPERSEDED_BY_FIELD} "${name}" is no file of ${folder}/: write the file name of the decision in its place`;
  }
  return null;
}

async function problemsOf(
  root: string,
  file: string,
  text: string,
  { type, folder }: Place,
): Promise<DocumentStatusFinding[]> {
  const findings: DocumentStatusFinding[] = [];
  const say = (field: DocumentStatusFinding['field'], message: string) =>
    findings.push({
      file,
      line: lineOf(text, field),
      field,
      message,
    });
  const [writtenType, status] = [fieldOf(text, 'type'), fieldOf(text, 'status')];
  const words = either(DOCUMENT_STATUSES[type]);
  if (writtenType === null)
    say('type', `no type: a document in ${folder}/ says type: ${type}`);
  else if (writtenType !== type) {
    const other = DocumentTypeSchema.safeParse(writtenType);
    say(
      'type',
      `type "${writtenType}" in ${folder}/: write type: ${type}${
        other.success
          ? `, or move the document to ${path.posix.join(path.posix.dirname(folder), DOCUMENT_TYPE_FOLDERS[other.data])}/`
          : ''
      }`,
    );
  }
  if (status === null) say('status', `no status: write ${words}`);
  else if (!DOCUMENT_STATUSES[type].some((word) => word === status))
    say('status', `status "${status}" is not one of ${type}: write ${words}`);
  else if (status === 'superseded') {
    const problem = await supersededProblem(root, file, text, folder);
    if (problem !== null) say(SUPERSEDED_BY_FIELD, problem);
  }
  return findings;
}

/**
 * The files that came into the repository since a moment: not in Git yet, or added by a commit since then.
 * `null` where Git cannot tell, as in a shallow clone, whose first commit seems to add everything.
 */
async function addedSince(root: string, since: string): Promise<Set<string> | null> {
  const ask = async (...args: string[]) => gitQuery(root, args, GIT_NAMES_MAX_BYTES);
  const shallow = await ask('rev-parse', '--is-shallow-repository');
  if (shallow === null || new TextDecoder().decode(shallow).trim() !== 'false')
    return null;
  const names = ['--name-only', '--relative', '--diff-filter=A', '-z'];
  const answers = await Promise.all([
    ask('ls-files', '--others', '--exclude-standard', '-z'),
    ask('diff', '--cached', ...names),
    ask(
      'log',
      `--since=${new Date(instantOf(since)).toISOString()}`,
      '--format=',
      ...names,
    ),
  ]);
  return new Set(
    answers.flatMap((answer) => (answer === null ? [] : decodeNullSeparated(answer))),
  );
}

/** The date a document was changed, else written, else the one its file name starts with. */
const datedAt = (file: string, text: string): string | null =>
  fieldOf(text, 'updated') ??
  fieldOf(text, 'created') ??
  /^\d{4}-\d{2}-\d{2}(?=-)/.exec(path.basename(file))?.[0] ??
  null;

/**
 * What the documents in `research/`, `decisions/` and `architecture/` say of themselves. A document changed
 * since `since` has to say its type and status; what an earlier one lacks is told apart and refuses nothing.
 */
export async function inspectDocumentStatuses(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
  readonly since?: string;
}): Promise<DocumentStatusReport> {
  const since = input.since ?? DOCUMENT_STATUS_SINCE;
  const passport = await readPassportForCatalog(input.root);
  const { roots } = await resolveDocumentationRoots(
    input.root,
    input.documentationRoots ??
      (passport === null
        ? DEFAULT_DOCUMENTATION_ROOTS
        : declaredLayout(passport).documentationRoots),
  );
  const report: DocumentStatusReport = {
    schema: 'document-status/v1',
    since,
    documents: [],
    findings: [],
    earlier: [],
    material: 0,
  };
  const vocabulary = declaredVocabulary(passport?.rules?.vocabulary);
  let added: Promise<Set<string> | null> | undefined;
  for (const { file, content } of await readMarkdownTargets(input)) {
    const place = placeOf(file, roots);
    if (place === null) continue;
    if (place.nested && frontmatterHeader(content) === null) {
      report.material += 1;
      continue;
    }
    const date = datedAt(file, content);
    const changedSince = async (moment: string) => {
      if (date !== null) return !precedes(date, moment);
      added ??= addedSince(input.root, since);
      return (await added)?.has(file) ?? false;
    };
    const plan =
      place.type === 'research' && vocabulary !== null
        ? researchPlanFindings(content, vocabulary)
        : [];
    if (plan.length > 0 && (await changedSince(input.since ?? RESEARCH_PLAN_SINCE)))
      report.findings.push(
        ...plan.map(
          (finding): DocumentStatusFinding => ({ file, field: PLAN_FIELD, ...finding }),
        ),
      );
    const problems = await problemsOf(input.root, file, content, place);
    if (problems.length === 0) {
      report.documents.push({
        file,
        type: place.type,
        status: fieldOf(content, 'status') ?? '',
        title: fieldOf(content, 'title'),
      });
      continue;
    }
    report[(await changedSince(since)) ? 'findings' : 'earlier'].push(...problems);
  }
  return report;
}

export const formatDocumentStatusFinding = (finding: DocumentStatusFinding): string =>
  `${finding.file}:${finding.line} ${finding.field} — ${finding.message}`;

/** How many earlier documents do not say how they stand, or `null` when all do. */
export function describeEarlierDocuments(report: DocumentStatusReport): string | null {
  const files = new Set(report.earlier.map(({ file }) => file)).size;
  if (files === 0) return null;
  return `${files} document(s) from before ${report.since.slice(0, 10)} do not say what they are or how they stand; \`devkit doc status\` lists them`;
}
