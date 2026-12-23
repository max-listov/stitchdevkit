import type { VocabularyWords } from '../../src/document-vocabulary.ts';
import { ru } from '../../src/locales/ru.ts';
import { zh } from '../../src/locales/zh.ts';

/**
 * Words a project chose for its own documents and declares in its passport, as it would for a
 * language this package ships no vocabulary for. None of them is a label of a ready vocabulary.
 */
export const house: VocabularyWords = {
  origin: 'Source',
  why: 'Reason',
  result: 'Outcome',
  plan: 'Steps',
  acceptance: 'Conditions',
  done: 'Built',
  verified: 'Proved',
  otherwise: 'Differs',
  rollout: 'Delivery',
  moved: 'Handed on',
  rejected: 'Dropped',
  slice: 'Part',
  audit: 'Inspection',
  epochSummary: 'Period summary',
  epochReleases: 'Period releases',
  placeholders: ['fine', 'ready'],
};

/** The spelling a writer uses for a key of a vocabulary. */
export function written(words: VocabularyWords, key: keyof VocabularyWords): string {
  const value = words[key];
  return typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : '';
}

/** A backlog written in one vocabulary, its text made of the vocabulary's own words. */
export interface Language {
  readonly name: string;
  /** What the passport declares: a ready name, or the words themselves. */
  readonly declaration: string | VocabularyWords;
  readonly words: VocabularyWords;
  readonly colon: string;
  readonly file: string;
  readonly title: string;
  readonly prose: string;
}

function language(
  name: string,
  declaration: string | VocabularyWords,
  words: VocabularyWords,
  colon: string,
): Language {
  const title = `${written(words, 'plan')} ${written(words, 'result')}`;
  return {
    name,
    declaration,
    words,
    colon,
    file: `2026-11-24-${title.replaceAll(' ', '-').toLowerCase()}.md`,
    title,
    prose: `${written(words, 'why')} ${written(words, 'acceptance')} ${written(words, 'epochReleases')}`,
  };
}

/** The ready vocabularies whose letters are not Latin, and one a project declares itself. */
export const LANGUAGES: readonly Language[] = [
  language('zh', 'zh', zh, '\uFF1A'),
  language('ru', 'ru', ru, ':'),
  language('declared', house, house, ':'),
];
