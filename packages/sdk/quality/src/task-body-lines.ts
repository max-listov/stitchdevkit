import { type FrontmatterSplit, splitFrontmatter } from '../../src/frontmatter.ts';

/**
 * The lines of a task body a reader of its markup looks at.
 *
 * Shared by the body parser and by the reader that names the vocabulary a corpus is
 * written in, so the two agree on frontmatter stripping and line numbering. Every line
 * is NFC-normalized: a label typed in decomposed form (U+04E3 as U+0438 and a combining
 * macron U+0304) is the same label as the one its vocabulary declares.
 */

/** The lines after the frontmatter, and how many lines stand before them. */
export interface BodyLines {
  readonly lines: string[];
  readonly offset: number;
}

/** Lines of the body, with the frontmatter removed but the numbering kept. */
export function bodyLines(
  text: string,
  split: FrontmatterSplit = splitFrontmatter(text),
): BodyLines {
  const offset = split.status === 'present' ? split.end + 1 : 0;
  const written = split.status === 'present' ? split.lines.slice(offset) : [text];
  /* One pass over the text: a line break composes with nothing, so the lines are the same. */
  const lines = written.join('\n').normalize('NFC').split('\n');
  return {
    lines: lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line)),
    offset,
  };
}
