import { isDeepStrictEqual } from 'node:util';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { DOCUMENT_ID_FIELD } from './document-id-schema.ts';
import { headerFieldEnd } from './header-field-lines.ts';

/** A field with the lines under it, taken out of the header; nothing when it is not there. */
function takeField(header: string[], field: string): string[] {
  const at = header.findIndex((line) => line.startsWith(`${field}:`));
  return at === -1 ? [] : header.splice(at, headerFieldEnd(header, at) - at);
}

/**
 * The one order of every header, of a task, a document and a work alike: `title`, `description`, whatever else
 * the author wrote in the order they wrote it, and the number on the last line, where it is in nobody's way.
 *
 * The same text for a header that stands so already; `null` for one that cannot be put so without changing what
 * it says.
 */
export function withOrderedHeader(source: string): string | null {
  const split = splitFrontmatter(source);
  if (split.status !== 'present') return source;
  const written = split.lines.slice(1, split.end);
  const rest = [...written];
  const [title, description, number] = ['title', 'description', DOCUMENT_ID_FIELD].map(
    (field) => takeField(rest, field),
  );
  const header = [...(title ?? []), ...(description ?? []), ...rest, ...(number ?? [])];
  if (header.every((line, index) => line === written[index])) return source;
  try {
    const says = (lines: readonly string[]) => Bun.YAML.parse(lines.join('\n'));
    if (!isDeepStrictEqual(says(written), says(header))) return null;
  } catch {
    // tolerates: a header that is not YAML, before or after; `null` leaves it as it is, and the check of headers names it.
    return null;
  }
  return [split.lines[0], ...header, ...split.lines.slice(split.end)].join('\n');
}

/** The first line of the file that is out of order, or `null` for a header in order. */
export function lineOutOfOrder(source: string): number | null {
  const ordered = withOrderedHeader(source);
  if (ordered === source) return null;
  /* It cannot be moved by a program; the header starts on the second line. */
  if (ordered === null) return 2;
  const lines = ordered.split('\n');
  return source.split('\n').findIndex((line, index) => line !== lines[index]) + 1;
}
