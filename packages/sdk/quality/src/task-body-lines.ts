import { splitFrontmatter } from '../../src/frontmatter.ts';

/**
 * The lines of a task body a reader of its markup looks at.
 *
 * Shared by the body parser and by the reader that names the vocabulary a corpus is
 * written in, so the two cannot disagree about which line is prose and which is a sample
 * inside a fence. Every line is NFC-normalized: a label typed in decomposed form (U+04E3 as
 * U+0438 and a combining macron U+0304) is the same label as the one its vocabulary declares.
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Lines of the body, with the frontmatter removed but the numbering kept. */
export function bodyLines(text: string): { lines: string[]; offset: number } {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, '').normalize('NFC'));
  const split = splitFrontmatter(text);
  if (split.status !== 'present') return { lines, offset: 0 };
  return { lines: lines.slice(split.end + 1), offset: split.end + 1 };
}

/**
 * The lines that are prose, by CommonMark's fence rules.
 *
 * A fence closes only on a run of the same character at least as long as the
 * one that opened it, so a four-backtick block quoting a three-backtick one is
 * one block. Toggling on any run of three — the way the earlier readers did —
 * turned the inner block's closing line into an opening one, and everything
 * after it into code.
 */
export function proseMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let open: { char: string; length: number } | null = null;
  for (const line of lines) {
    if (open === null) {
      const match = FENCE_OPEN.exec(line);
      const run = match?.[1];
      if (
        run !== undefined &&
        !(run.startsWith('`') && (match?.[2] ?? '').includes('`'))
      ) {
        open = { char: run.charAt(0), length: run.length };
        mask.push(false);
        continue;
      }
      mask.push(true);
      continue;
    }
    const closing = new RegExp(`^ {0,3}\\${open.char}{${open.length},}[ \\t]*$`);
    if (closing.test(line)) open = null;
    mask.push(false);
  }
  return mask;
}
