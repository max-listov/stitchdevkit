import type { DocumentVocabulary } from './document-vocabulary.ts';

/**
 * Whether the evidence under a tick says nothing.
 *
 * Decided by the whole field and never by a word inside it: a value that is empty,
 * punctuation alone, or exactly one of the stock words the vocabulary lists as saying
 * nothing (`ok`, `TODO`, `n/a`). What a sentence of evidence means is not read at all —
 * that a part of the work is not done is written as a structural outcome of the
 * vocabulary (a moved or rejected line), which the rules read without understanding prose.
 */

const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]/gu;
const PUNCTUATION_ONLY = /^[\s\p{P}\p{S}]*$/u;

/** Whether a piece of evidence says nothing: empty, punctuation, or a stock word of the vocabulary. */
export function isPlaceholderText(
  value: string,
  vocabulary: DocumentVocabulary,
): boolean {
  const text = value
    .normalize('NFC')
    .replace(INVISIBLE, '')
    .replace(/`/g, '')
    .trim()
    .toLowerCase();
  if (PUNCTUATION_ONLY.test(text)) return true;
  return vocabulary.placeholders.has(text.replace(/[\s.!,;:。！，；：]+$/u, ''));
}
