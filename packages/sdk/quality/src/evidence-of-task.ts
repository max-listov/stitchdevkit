import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { findDocumentRepositoryRoot } from './document-media-files.ts';
import {
  type DocumentVocabulary,
  declaredVocabulary,
  documentVocabulary,
  READY_VOCABULARY_NAMES,
} from './document-vocabulary.ts';
import {
  EVIDENCE_MANIFEST,
  type EvidenceManifest,
  evidenceDirOf,
  evidenceMatchText,
} from './evidence/schema.ts';
import { type EvidenceFinding, toPosixRelative } from './evidence-files.ts';
import { readPassportForCatalog } from './passport.ts';
import { parseTaskBody, type TaskBodyItem } from './task-body.ts';

/** A task and the folder its evidence belongs into. */
export interface EvidenceOfTask {
  readonly root: string;
  /** The path of the task from the root of its repository. */
  readonly task: string;
  readonly folder: string;
}

/** Where the evidence of a task lies, or `null` when the path is not one of a task in a backlog. */
export async function evidenceOfTask(file: string): Promise<EvidenceOfTask | null> {
  const absolute = path.resolve(file);
  const docs = /^(.*)[\\/]backlog[\\/][^\\/]+[\\/][^\\/]+\.md$/u.exec(absolute)?.[1];
  if (docs === undefined) return null;
  const root = (await findDocumentRepositoryRoot(absolute)) ?? path.dirname(docs);
  const task = toPosixRelative(root, absolute);
  const folder = evidenceDirOf(task);
  return folder === null ? null : { root, task, folder: path.join(root, folder) };
}

export const vocabularyOf = async (root: string): Promise<DocumentVocabulary | null> =>
  declaredVocabulary((await readPassportForCatalog(root))?.rules?.vocabulary);

/** The words of an item with the lines it is wrapped onto, up to its first field, step or outcome. */
function wholeText(item: TaskBodyItem, lines: readonly string[]): string {
  const marked = new Set(
    [...item.fields, ...item.steps, ...item.outcomes].map(({ line }) => line),
  );
  const words = [item.text];
  for (let line = item.line + 1; line <= lines.length; line += 1) {
    const text = lines[line - 1] ?? '';
    if (marked.has(line) || !/^[ \t]{2,}(?![-*+][ \t])\S/u.test(text)) break;
    words.push(text.trim());
  }
  return words.join(' ');
}

/** The claims of a manifest that are no part of an acceptance item of the task. */
export async function unprovenClaims(
  of: EvidenceOfTask,
  manifest: EvidenceManifest,
): Promise<EvidenceFinding[]> {
  const claims = manifest.rounds.flatMap(({ items }) =>
    items.flatMap(({ id, proves = [] }) => proves.map((words) => ({ id, words }))),
  );
  if (claims.length === 0) return [];
  const text = await readFile(path.join(of.root, of.task), 'utf8');
  const lines = text.split('\n');
  const declared = await vocabularyOf(of.root);
  /* The task of a repository that declares no words is read in each language this package knows. */
  const vocabularies = declared
    ? [declared]
    : READY_VOCABULARY_NAMES.map((name) => documentVocabulary(name));
  const accepted = vocabularies
    .flatMap((vocabulary) => parseTaskBody(text, vocabulary).items)
    .filter(({ section }) => section === 'acceptance')
    .map((item) => evidenceMatchText(wholeText(item, lines)));
  return claims
    .filter(
      ({ words }) => !accepted.some((item) => item.includes(evidenceMatchText(words))),
    )
    .map(({ id, words }) => ({
      path: toPosixRelative(of.root, path.join(of.folder, EVIDENCE_MANIFEST)),
      reason: 'unproven-claim',
      detail: `${id} proves «${words}», which no acceptance item of ${of.task} says`,
    }));
}
