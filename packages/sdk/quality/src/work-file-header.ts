import {
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  type Pair,
  parseDocument,
  visit,
} from 'yaml';
import { frontmatterHeader } from '../../src/frontmatter.ts';

/** Where something stands in the header: names and places from its top, `['fields', 3, 'type']`. */
export type HeaderPath = readonly (string | number)[];

/** What the YAML of a header says is wrong, before anybody reads its fields. */
export type WorkHeaderProblem =
  | { code: 'header-unreadable'; line: number; args: { reason: string; hash: boolean } }
  | { code: 'word-cut'; line: number; args: { word: string; rest: string } };

/** The header of a work: every word as the text it is written with, and the line of each place in it. */
export interface WorkHeader {
  readonly id: string | null;
  readonly title: string | null;
  readonly type: string | null;
  /** Whether `fields` is written, also when nothing stands in it. */
  readonly hasFields: boolean;
  readonly fields: unknown;
  readonly view: unknown;
  readonly problems: WorkHeaderProblem[];
  lineOf(path: HeaderPath): number;
}

/** The header starts on the second line of the file. */
const LINES_ABOVE = 1;

/** A `#` after a space begins a comment, so the rest of an unquoted value is gone. */
const CUT_BY_HASH = /[^\s,{[:-]\s+#\S/;

const keyOf = (pair: Pair): string =>
  isScalar(pair.key) ? String(pair.key.value) : String(pair.key);

/**
 * Read the header of a work, or `null` when the text has none.
 *
 * The schema is `failsafe`: `012`, `true` and `2026` stay the words somebody wrote. A header that is not YAML has no
 * fields, and the one problem says where it stops being read.
 */
export function readWorkHeader(text: string): WorkHeader | null {
  const header = frontmatterHeader(text);
  if (header === null) return null;
  const lines = new LineCounter();
  const document = parseDocument(header, {
    schema: 'failsafe',
    version: '1.2',
    lineCounter: lines,
    prettyErrors: false,
    uniqueKeys: true,
  });
  const lineAt = (offset: number) => lines.linePos(offset).line + LINES_ABOVE;
  const source = header.split('\n');

  const [error] = document.errors;
  if (error !== undefined) {
    const line = lineAt(Math.min(error.pos[0], header.length));
    /* A comment that swallows a closing bracket is noticed on the line after it. */
    const cut = [line, line - 1].find((at) =>
      CUT_BY_HASH.test(source[at - 1 - LINES_ABOVE] ?? ''),
    );
    return {
      id: null,
      title: null,
      type: null,
      hasFields: /^fields:/m.test(header),
      fields: undefined,
      view: undefined,
      problems: [
        {
          code: 'header-unreadable',
          line: cut ?? line,
          args: {
            reason: error.message.split('\n')[0] ?? '',
            hash: cut !== undefined,
          },
        },
      ],
      lineOf: () => cut ?? line,
    };
  }

  const root = document.contents;
  const word = (name: string): string | null => {
    const value: unknown = isMap(root) ? root.get(name) : undefined;
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const written = (name: string): unknown =>
    isMap(root) ? root.get(name, true) : undefined;
  const plain = (name: string): unknown => {
    const node = written(name);
    if (!isNode(node)) return undefined;
    /* `fields:` with nothing behind it says as much as no such line. */
    if (isScalar(node) && node.value === '') return undefined;
    /* A `Map` keeps the words of `options` in their order; an object puts those that are numbers first. */
    return node.toJS(document, { mapAsMap: true });
  };

  const problems: WorkHeaderProblem[] = [];
  for (const part of ['fields', 'view']) {
    const node = written(part);
    if (!isNode(node)) continue;
    visit(node, {
      Scalar(_, scalar) {
        const rest = scalar.comment;
        if (scalar.type !== 'PLAIN' || !rest || /^\s/.test(rest)) return;
        problems.push({
          code: 'word-cut',
          line: lineAt(scalar.range?.[0] ?? 0),
          args: { word: String(scalar.value), rest },
        });
      },
    });
  }

  const lineOf = (path: HeaderPath): number => {
    let at: unknown = root;
    let offset = 0;
    for (const step of path) {
      let next: unknown;
      const value = isPair(at) ? at.value : at;
      const inside = isAlias(value) ? value.resolve(document) : value;
      if (typeof step === 'number')
        next = isSeq(inside) || isMap(inside) ? inside.items[step] : undefined;
      else if (isMap(inside)) next = inside.items.find((pair) => keyOf(pair) === step);
      /* A word of `options` is a pair already: its name leads to itself. */
      if (next === undefined && isPair(at) && keyOf(at) === step) next = at;
      if (next === undefined) break;
      at = next;
      const place = isPair(next) ? next.key : next;
      offset = (isNode(place) ? place.range?.[0] : undefined) ?? offset;
    }
    return lineAt(offset);
  };

  return {
    id: word('id'),
    title: word('title'),
    type: word('type'),
    hasFields: isMap(root) && root.has('fields'),
    fields: plain('fields'),
    view: plain('view'),
    problems,
    lineOf,
  };
}
