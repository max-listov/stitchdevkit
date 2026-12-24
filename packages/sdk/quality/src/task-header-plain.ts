/** Where a value of a header starts, one-based within the header, and whether it was in quotes. */
export interface ValuePlace {
  readonly line: number;
  readonly column: number;
  readonly quoted: boolean;
}

/** A header read without a YAML parser. */
export interface PlainHeader {
  readonly values: Record<string, unknown>;
  /** The place of every value but an empty one, by its path: `related`, `related.0`, `related.0.ref`. */
  readonly places: ReadonlyMap<string, ValuePlace>;
}

const FIELD = /^([A-Za-z][A-Za-z0-9_-]*):(?: +(.*))?$/;
const ITEM = /^( *)- +(.*)$/;
/** What a plain word cannot start with, or what makes it something else further on. */
const NOT_PLAIN = /^[\s\-?:,[\]{}#&*!|>'"%@`]|:(?: |$)| #/;
const NOT_IN_FLOW = /[[\]{},"'#]/;
const RESERVED = /^(?:null|true|false|~)$/i;
const INTEGER = /^[-+]?\d+$/;

interface Scalar {
  readonly value: string | number;
  readonly quoted: boolean;
}

/** A word in quotes without an escape, or a plain one; `null` when YAML could mean more by it. */
function scalarOf(written: string): Scalar | null {
  const quote = written[0];
  if (quote === '"' || quote === "'") {
    const inner = written.slice(1, -1);
    return written.length > 1 &&
      written.endsWith(quote) &&
      !inner.includes(quote) &&
      !inner.includes('\\')
      ? { value: inner, quoted: true }
      : null;
  }
  if (written === '' || NOT_PLAIN.test(written) || RESERVED.test(written)) return null;
  if (INTEGER.test(written)) return { value: Number(written), quoted: false };
  /* Every other number (`1.5`, `1e3`, `0x1F`) is left to the parser that owns their spellings. */
  if (written[0] === '.' || written[0] === '+' || !Number.isNaN(Number(written)))
    return null;
  return { value: written, quoted: false };
}

/** The words of `[a, b]` and where each starts within it. */
function flowOf(written: string): (Scalar & { readonly start: number })[] | null {
  if (!written.endsWith(']')) return null;
  const inner = written.slice(1, -1);
  if (inner.trim() === '') return [];
  const words: (Scalar & { readonly start: number })[] = [];
  let start = 1;
  for (const part of inner.split(',')) {
    const word = part.trim();
    const scalar = NOT_IN_FLOW.test(word) ? null : scalarOf(word);
    if (scalar === null) return null;
    words.push({ ...scalar, start: start + part.length - part.trimStart().length });
    start += part.length + 1;
  }
  return words;
}

/**
 * Reads the header nearly every task has: one field per line, a list of words, a list of short
 * records. `null` for anything else, and then YAML reads the whole of it.
 *
 * It is here for time alone. A YAML parser builds a tree with the place of every token, and over the
 * thousands of tasks of a board that tree was most of the work. So this reader may only be
 * narrower than YAML and never different: whatever has a second meaning (a comment, an escape, a
 * folded line, an anchor, a repeated field, a number that is not whole) is refused and not
 * interpreted. `a-plain-header-reads-as-yaml-reads-it.test.ts` holds the two against each other.
 */
export function readPlainHeader(text: string): PlainHeader | null {
  if (/[^\P{Cc}\n]|[\p{Zl}\p{Zp}]|\u{FEFF}/u.test(text)) return null;
  const lines = text.split('\n').map((line) => line.trimEnd());
  const values: Record<string, unknown> = {};
  const places = new Map<string, ValuePlace>();
  const place = (path: string, line: number, column: number, quoted: boolean) =>
    places.set(path, { line: line + 1, column: column + 1, quoted });

  /** `name: value` that starts at `column` of line `at`, into `record`. */
  const take = (
    record: Record<string, unknown>,
    line: { at: number; column: number; text: string },
    path: string,
  ): string | null => {
    const [, name, written] = FIELD.exec(line.text) ?? [];
    if (name === undefined || Object.hasOwn(record, name)) return null;
    if (written === undefined || written === '') {
      record[name] = null;
      return name;
    }
    const column = line.column + line.text.length - written.length;
    if (written.startsWith('[')) {
      const words = flowOf(written);
      if (words === null) return null;
      record[name] = words.map(({ value }) => value);
      place(`${path}${name}`, line.at, column, false);
      for (const [index, { start, quoted }] of words.entries())
        place(`${path}${name}.${index}`, line.at, column + start, quoted);
      return name;
    }
    const scalar = scalarOf(written);
    if (scalar === null) return null;
    record[name] = scalar.value;
    place(`${path}${name}`, line.at, column, scalar.quoted);
    return name;
  };

  let at = 0;
  while (at < lines.length) {
    const field = lines[at] ?? '';
    if (field === '') {
      at += 1;
      continue;
    }
    const name = take(values, { at, column: 0, text: field }, '');
    if (name === null) return null;
    at += 1;
    if (values[name] !== null) continue;
    const items: unknown[] = [];
    const [, lead] = ITEM.exec(lines[at] ?? '') ?? [];
    if (lead === undefined) continue;
    place(name, at, lead.length, false);
    while (at < lines.length) {
      const [whole = '', indent, content = ''] = ITEM.exec(lines[at] ?? '') ?? [];
      if (indent === undefined) break;
      if (indent !== lead) return null;
      const column = whole.length - content.length;
      const path = `${name}.${items.length}`;
      if (!FIELD.test(content)) {
        const scalar = scalarOf(content);
        if (scalar === null) return null;
        items.push(scalar.value);
        place(path, at, column, scalar.quoted);
        at += 1;
        continue;
      }
      const record: Record<string, unknown> = {};
      place(path, at, column, false);
      if (take(record, { at, column, text: content }, `${path}.`) === null) return null;
      at += 1;
      const margin = ' '.repeat(column);
      while (at < lines.length) {
        const line = lines[at] ?? '';
        if (!line.startsWith(margin) || line[column] === ' ') break;
        const next = { at, column, text: line.slice(column) };
        if (take(record, next, `${path}.`) === null) return null;
        at += 1;
      }
      items.push(record);
    }
    values[name] = items;
  }
  return Object.keys(values).length === 0 ? null : { values, places };
}
