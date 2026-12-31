import { randomInt } from 'node:crypto';
import path from 'node:path';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { BACKLOG_STAGES, type BacklogStage } from './backlog-reference.ts';
import { documentIdRefusedBy, numbersForbiddenBy } from './document-id-known.ts';
import {
  DOCUMENT_ID_FIELD,
  DOCUMENT_ID_LENGTH,
  type DocumentIdFinding,
  type DocumentIdsReport,
  documentIdCheckSign,
  documentIdProblem,
  isDocumentId,
} from './document-id-schema.ts';
import { readMarkdownTargets } from './document-media-files.ts';
import { documentPassportAt } from './document-passport.ts';
import { headerOrderOf } from './document-stamp.ts';
import { rewriteDocument } from './document-transaction.ts';
import { withHeaderField } from './task-text.ts';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const SIGNS = `0123456789${LETTERS}`;

/** A new number. `taken` are those of the documents at hand; of fifty billion, one elsewhere is not met. */
export function newDocumentId(taken: ReadonlySet<string> = new Set()): string {
  for (;;) {
    let start = LETTERS.charAt(randomInt(LETTERS.length));
    while (start.length < DOCUMENT_ID_LENGTH - 1)
      start += SIGNS.charAt(randomInt(SIGNS.length));
    const id = start + documentIdCheckSign(start);
    if (!taken.has(id)) return id;
  }
}

interface WrittenId {
  readonly value: string;
  /** One-based, in the file. */
  readonly line: number;
}

/** The number as it stands in the header, unquoted; `null` where the header has none. */
function writtenId(text: string): WrittenId | null {
  const split = splitFrontmatter(text);
  if (split.status !== 'present') return null;
  const at = split.header
    .split('\n')
    .findIndex((line) => line.startsWith(`${DOCUMENT_ID_FIELD}:`));
  if (at === -1) return null;
  const line = split.header.split('\n')[at] ?? '';
  const value = line
    .slice(DOCUMENT_ID_FIELD.length + 1)
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2');
  return { value, line: at + 2 };
}

/** The number of a document, or `null` when it has none that DevKit gave. */
export function documentIdOf(text: string): string | null {
  const written = writtenId(text);
  return written !== null && isDocumentId(written.value) ? written.value : null;
}

/** A task written for another project, by its path: `outbox/<recipient>/…`. */
const isDraftForAnother = (file: string): boolean =>
  /(?:^|\/)outbox\/[^/]+\//.test(file.replaceAll('\\', '/'));

/**
 * The number a task or document without one gets where it lies, or `null` when it gets none there: the DevKit of
 * the repository refuses the field, or the task is a draft for another project, whose DevKit may refuse it.
 */
export async function numberFor(root: string, file: string): Promise<string | null> {
  if (isDraftForAnother(file) || (await documentIdRefusedBy(root)) !== null) return null;
  return newDocumentId();
}

/** The stage a task lies in by its path, or `null` for a document. */
function stageOf(file: string): BacklogStage | null {
  const folder = path.posix.basename(path.posix.dirname(file));
  const above = path.posix.basename(path.posix.dirname(path.posix.dirname(file)));
  return above === 'backlog'
    ? (BACKLOG_STAGES.find((stage) => stage === folder) ?? null)
    : null;
}

interface Documents {
  /** Its name before each file, where several repositories are read at once. */
  readonly name?: string;
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}

/** Numbers that are written wrong, made up, stand where none may be, or in two files, also of different repositories. */
export async function inspectDocumentIds(
  repositories: readonly Documents[],
): Promise<DocumentIdFinding[]> {
  const findings: DocumentIdFinding[] = [];
  const places = new Map<string, { file: string; line: number }[]>();
  for (const repository of repositories) {
    const forbidden = await numbersForbiddenBy(path.resolve(repository.root));
    for (const { file: own, content } of await readMarkdownTargets(repository)) {
      const written = writtenId(content);
      if (written === null) continue;
      const file = repository.name === undefined ? own : `${repository.name}:${own}`;
      const problem = documentIdProblem(written.value);
      if (forbidden !== null)
        findings.push({
          file,
          line: written.line,
          id: written.value,
          message: `${forbidden}: take the line out`,
        });
      else if (problem !== null)
        findings.push({
          file,
          line: written.line,
          id: written.value,
          message: `${problem}: take the line out and run \`devkit doc id ${own} --write\``,
        });
      else
        places.set(written.value, [
          ...(places.get(written.value) ?? []),
          { file, line: written.line },
        ]);
    }
  }
  for (const [id, files] of places)
    if (files.length > 1)
      for (const { file, line } of files)
        findings.push({
          file,
          line,
          id,
          message: `id ${id} stands in ${files
            .filter((other) => other.file !== file)
            .map((other) => other.file)
            .join(
              ', ',
            )} too: a copy takes its line out and gets a number of its own from \`devkit doc id\``,
        });
  return findings.sort((left, right) => left.file.localeCompare(right.file));
}

export const formatDocumentIdFinding = (finding: DocumentIdFinding): string =>
  `${finding.file}:${finding.line} ${finding.message}`;

/**
 * Give a number to every document of a repository that has none, and to its open tasks; without `write` only
 * say which. A closed task gets one when it is named by itself. Nothing but the one line is written, so an edit
 * nobody has committed stays, and Git's index is not touched. A second run finds nothing to give. A repository
 * whose own DevKit refuses the field gets nothing, and the report says why.
 */
export async function giveDocumentIds(
  input: Documents & { readonly write: boolean },
): Promise<DocumentIdsReport> {
  const { write: asked, ...documents } = input;
  const refused = await documentIdRefusedBy(path.resolve(input.root));
  const write = asked && refused === null;
  const isForbidden = (await numbersForbiddenBy(path.resolve(input.root))) !== null;
  const all = await readMarkdownTargets({
    root: input.root,
    ...(input.documentationRoots === undefined
      ? {}
      : { documentationRoots: input.documentationRoots }),
  });
  const taken = new Set(all.flatMap(({ content }) => documentIdOf(content) ?? []));
  const named = new Set(input.targets ?? []);
  const report: DocumentIdsReport = {
    schema: 'document-ids/v1',
    written: write,
    refused,
    isForbidden,
    given: [],
    known: 0,
    closed: 0,
    passedOver: [],
    findings: await inspectDocumentIds([documents]),
  };
  if (isForbidden) return report;
  const read = input.targets === undefined ? all : await readMarkdownTargets(documents);
  for (const { absolute, file, content } of read) {
    if (writtenId(content) !== null) {
      report.known += 1;
      continue;
    }
    if (stageOf(file) === 'done' && !named.has(file)) {
      report.closed += 1;
      continue;
    }
    if (isDraftForAnother(file)) {
      report.passedOver.push({
        file,
        reason:
          'it is written for another project, which gives it a number when it arrives',
      });
      continue;
    }
    const split = splitFrontmatter(content);
    if (split.status !== 'present' || split.crlf) {
      report.passedOver.push({
        file,
        reason:
          split.status === 'absent'
            ? 'it has no header'
            : split.status === 'unclosed'
              ? 'its header is not closed'
              : 'its header ends its lines with CRLF',
      });
      continue;
    }
    const id = newDocumentId(taken);
    taken.add(id);
    const order = headerOrderOf(await documentPassportAt(absolute));
    const kept = write
      ? await rewriteDocument({ file: absolute }, async ({ source }) => {
          /* Somebody may have given it one since it was read. */
          const now = documentIdOf(source);
          return {
            source:
              now === null
                ? withHeaderField(source, DOCUMENT_ID_FIELD, id, order)
                : source,
            result: now ?? id,
          };
        })
      : id;
    report.given.push({ file, id: kept });
  }
  return report;
}
