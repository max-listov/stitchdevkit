/*
 * Where a Markdown document's header ends.
 *
 * Eight readers each cut the header their own way — a regex, an `indexOf('\n---\n')`, a line scan — and
 * disagreed about carriage returns, trailing blanks on the fence and a header that never closes. A
 * reader that needs the fields reads them from `header`; one that rewrites the document works on
 * `lines` and `end` and keeps every byte it does not touch.
 */
const FENCE = /^---[ \t]*\r?$/;

export type FrontmatterSplit =
  /** The document does not start with a fence. */
  | { status: 'absent' }
  /** The fence opens and nothing closes it. */
  | { status: 'unclosed' }
  | {
      status: 'present';
      /** Every line of the document, as split on `\n`; a `\r` at the end of a line is kept. */
      lines: readonly string[];
      /** The index in `lines` of the closing fence; the header is `lines[1..end)`. */
      end: number;
      /** The header lines without their line endings, joined by `\n`. */
      header: string;
      /** Whether the fences or the header use `\r\n`. */
      crlf: boolean;
    };

export function splitFrontmatter(text: string): FrontmatterSplit {
  const lines = text.split('\n');
  if (!FENCE.test(lines[0] ?? '')) return { status: 'absent' };
  const end = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (end === -1) return { status: 'unclosed' };
  const header = lines
    .slice(1, end)
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return {
    status: 'present',
    lines,
    end,
    header: header.join('\n'),
    crlf: lines.slice(0, end + 1).some((line) => line.endsWith('\r')),
  };
}

/** The header text, or `null` when the document has none that closes. */
export function frontmatterHeader(text: string): string | null {
  const split = splitFrontmatter(text);
  return split.status === 'present' ? split.header : null;
}
