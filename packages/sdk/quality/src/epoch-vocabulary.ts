import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { epochJournalNames } from '../../src/epoch-journal-fs.ts';
import { type DocumentVocabulary, declaredVocabulary } from './document-vocabulary.ts';
import {
  undeclaredVocabularyHint,
  vocabulariesOfCorpus,
} from './document-vocabulary-declaration.ts';
import { readPassport } from './passport.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

/** The text of every journal in `directory`: its Markdown files but the README and `_` templates. */
export async function epochJournalTexts(directory: string): Promise<string[]> {
  const names = await epochJournalNames(directory);
  return Promise.all(names.map((name) => readFile(join(directory, name), 'utf8')));
}

/**
 * The vocabulary a repository's epoch journals are read in, or the refusal that names it.
 *
 * The journal parser takes its words from the caller; the caller here is a repository, so the
 * words are the ones its passport declares. A directory holding journals in a repository that
 * declared none is refused with the declaration it owes; a directory with none needs no words.
 */
export async function epochJournalVocabulary(
  root: string,
  directory: string,
): Promise<{ vocabulary: DocumentVocabulary } | { refusal: string } | { journals: 0 }> {
  const declared = declaredVocabulary((await readPassport(root))?.rules?.vocabulary);
  if (declared !== null) return { vocabulary: declared };
  const texts = await epochJournalTexts(directory);
  if (texts.length === 0) return { journals: 0 };
  return {
    refusal: `vocabulary-undeclared: ${undeclaredVocabularyHint(vocabulariesOfCorpus(texts), PASSPORT_FILE, { subject: 'epoch journals', writes: false })}`,
  };
}
