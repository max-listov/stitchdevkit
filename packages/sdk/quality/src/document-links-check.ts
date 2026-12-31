import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import {
  type DocumentLink,
  documentLinks,
  isDocumentMediaMoment,
} from './document-media/mentions.ts';
import { documentNamesOf, readMarkdownTargets } from './document-media-files.ts';
import { repositoriesOfMachine } from './project/machine.ts';

/** One link of a document that leads nowhere, or one nobody could follow. */
export interface DocumentLinkFileFinding {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly message: string;
}

/** Result of inspecting local Markdown links across files or documentation roots. */
export interface DocumentLinksInspectionReport {
  readonly root: string;
  readonly checkedFiles: number;
  readonly findings: DocumentLinkFileFinding[];
  /** Links to documents of repositories this machine does not have: they may be right. */
  readonly notChecked: DocumentLinkFileFinding[];
}

/** Format one local Markdown link finding as `file:line target — message`. */
export function formatDocumentLinkFinding(finding: DocumentLinkFileFinding): string {
  return `${finding.file}:${finding.line} ${finding.target} — ${finding.message}`;
}

/** The links to local files that are not a moment of a video or a sound, which the media check owns. */
function localLinkMentions(markdown: string): DocumentLink[] {
  return documentLinks(markdown).filter(
    ({ target }) =>
      target !== '' &&
      !target.startsWith('#') &&
      !target.startsWith('//') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(target) &&
      !isDocumentMediaMoment(target),
  );
}

/** `owner/repository:` before a document, the address the field `related` takes too. */
const ELSEWHERE = /^[\w.-]+\/[\w.-]+:/;

/** Finds the document a link names in another repository, asking the machine once for a whole inspection. */
function documentsElsewhere(root: string) {
  let machine: Promise<ReadonlyMap<string, readonly string[]>> | undefined;
  const names = new Map<string, Promise<ReadonlySet<string>>>();
  const namesIn = (checkout: string) => {
    const known = names.get(checkout) ?? documentNamesOf(checkout);
    names.set(checkout, known);
    return known;
  };
  /** What is wrong with the address, or that nobody here can tell; `null` for a document that is there. */
  return async (
    address: string,
  ): Promise<{ message: string; checked: boolean } | null> => {
    const parsed = parseBacklogReference(address);
    if (!parsed.ok) return { message: parsed.refusal.hint, checked: true };
    const { reference } = parsed;
    if (reference.kind !== 'foreign-task' && reference.kind !== 'foreign-path')
      return { message: `${address} names no document of a repository`, checked: true };
    machine ??= repositoriesOfMachine([root]);
    const checkouts = (await machine).get(reference.key) ?? [];
    if (checkouts.length === 0)
      return {
        message: `not checked: this machine has no ${reference.key}`,
        checked: false,
      };
    for (const checkout of checkouts)
      if (
        reference.kind === 'foreign-path'
          ? await isDocumentAt(checkout, reference.path)
          : (await namesIn(checkout)).has(reference.name)
      )
        return null;
    return {
      message: `broken link: ${reference.key} has no such document`,
      checked: true,
    };
  };
}

async function isDocumentAt(checkout: string, file: string): Promise<boolean> {
  const absolute = path.resolve(checkout, file);
  const inside = path.relative(checkout, absolute);
  return (
    inside !== '' &&
    !inside.startsWith('..') &&
    (await lstatOrNull(absolute))?.isFile() === true
  );
}

/** What is wrong with a link to a file of the same repository. */
async function localProblem(
  root: string,
  document: string,
  target: string,
): Promise<string | null> {
  if (target.startsWith('/')) return 'absolute path is not allowed; use a relative link';
  const resolved = path.resolve(path.dirname(document), target);
  const inside = path.relative(root, resolved);
  if (inside.startsWith('..') || path.isAbsolute(inside))
    return 'local link escapes repository root';
  return (await lstatOrNull(resolved)) === null
    ? 'broken local link: target does not exist'
    : null;
}

/**
 * Inspect the Markdown links (`[label](target)`) inside files or documentation roots: a relative one, and
 * `owner/repository:<task>.md` or `owner/repository:<path>.md`, a document of another repository. A task is named
 * without its stage, so its next move breaks no link. What lies in a repository this machine does not have is
 * said and is no finding.
 */
export async function inspectDocumentLinks(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<DocumentLinksInspectionReport> {
  const root = path.resolve(input.root);
  const documents = await readMarkdownTargets(input);
  const findings: DocumentLinkFileFinding[] = [];
  const notChecked: DocumentLinkFileFinding[] = [];
  const elsewhere = documentsElsewhere(root);
  for (const { absolute, file, content } of documents)
    for (const { line, target } of localLinkMentions(content)) {
      const written = target.split('#')[0]?.split('?')[0] ?? '';
      if (written === '') continue;
      let decoded: string;
      try {
        decoded = decodeURI(written);
      } catch {
        // tolerates: malformed percent-encoding is surfaced as a structured link finding.
        findings.push({
          file,
          line,
          target,
          message: 'malformed percent-encoding in local link',
        });
        continue;
      }
      if (ELSEWHERE.test(decoded)) {
        const problem = await elsewhere(decoded);
        if (problem !== null)
          (problem.checked ? findings : notChecked).push({
            file,
            line,
            target,
            message: problem.message,
          });
        continue;
      }
      const message = await localProblem(root, absolute, decoded);
      if (message !== null) findings.push({ file, line, target, message });
    }
  return { root, checkedFiles: documents.length, findings, notChecked };
}
