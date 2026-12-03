import { splitFrontmatter } from '../../src/frontmatter.ts';

/**
 * The lines of a task body a reader of its markup looks at.
 *
 * Shared by the body parser and by the reader that names the vocabulary a corpus is
 * written in, so the two agree on frontmatter stripping and line numbering. Every line
 * is NFC-normalized: a label typed in decomposed form (U+04E3 as U+0438 and a combining
 * macron U+0304) is the same label as the one its vocabulary declares.
 */

/** Lines of the body, with the frontmatter removed but the numbering kept. */
export function bodyLines(text: string): { lines: string[]; offset: number } {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, '').normalize('NFC'));
  const split = splitFrontmatter(text);
  if (split.status !== 'present') return { lines, offset: 0 };
  return { lines: lines.slice(split.end + 1), offset: split.end + 1 };
}
