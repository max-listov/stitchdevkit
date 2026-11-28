/**
 * Inline code spans of one Markdown text, found in linear time.
 *
 * CommonMark closes a span on the next backtick run of exactly the opening run's length; an
 * opening run with no such partner is literal text. A backtracking expression for that rule
 * (`` (`+)(?:(?!\1)[\s\S])+?\1 ``) is cubic on a line of backticks and, past about a second,
 * the engine abandons the search and returns the text unchanged — a slower gate that also
 * answers differently. This scan reads every run once and keeps one cursor per run length.
 */
export interface InlineCodeSpan {
  /** Index of the opening backtick. */
  readonly start: number;
  /** Index just past the closing backtick run. */
  readonly end: number;
  /** The text between the runs, as written. */
  readonly content: string;
}

export function inlineCodeSpans(text: string): InlineCodeSpan[] {
  const runs: { index: number; length: number }[] = [];
  for (let index = 0; index < text.length; ) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    let end = index;
    while (end < text.length && text[end] === '`') end += 1;
    runs.push({ index, length: end - index });
    index = end;
  }
  const byLength = new Map<number, number[]>();
  runs.forEach((run, position) => {
    const list = byLength.get(run.length);
    if (list === undefined) byLength.set(run.length, [position]);
    else list.push(position);
  });
  const cursor = new Map<number, number>();
  const spans: InlineCodeSpan[] = [];
  for (let position = 0; position < runs.length; ) {
    const open = runs[position];
    if (open === undefined) break;
    const sameLength = byLength.get(open.length) ?? [];
    let next = cursor.get(open.length) ?? 0;
    while (next < sameLength.length && (sameLength[next] ?? 0) <= position) next += 1;
    cursor.set(open.length, next);
    const closing = sameLength[next];
    const close = closing === undefined ? undefined : runs[closing];
    if (closing === undefined || close === undefined) {
      position += 1;
      continue;
    }
    spans.push({
      start: open.index,
      end: close.index + close.length,
      content: text.slice(open.index + open.length, close.index),
    });
    position = closing + 1;
  }
  return spans;
}

/** The text with every inline code span replaced by what `replace` returns for it. */
export function replaceInlineCode(
  text: string,
  replace: (span: InlineCodeSpan) => string,
): string {
  let result = '';
  let from = 0;
  for (const span of inlineCodeSpans(text)) {
    result += text.slice(from, span.start) + replace(span);
    from = span.end;
  }
  return result + text.slice(from);
}
