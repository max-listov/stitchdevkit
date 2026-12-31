/** One attribute of a tag, its value with the character references read. */
export interface MarkupAttribute {
  readonly name: string;
  readonly value: string;
  readonly at: number;
}

/** What stands in a piece of HTML, in its order. */
export type MarkupToken =
  | {
      readonly kind: 'open';
      readonly name: string;
      readonly at: number;
      readonly attributes: readonly MarkupAttribute[];
      /** Written as `<name/>`. Only an element of an `svg` is closed by it. */
      readonly selfClosing: boolean;
    }
  | { readonly kind: 'close'; readonly name: string; readonly at: number }
  /** The words of an element that holds no tags, such as `style`. */
  | {
      readonly kind: 'words';
      readonly name: string;
      readonly at: number;
      readonly text: string;
    }
  /** Something that never ends, so a browser takes all that follows into it. */
  | { readonly kind: 'endless'; readonly what: string; readonly at: number };

/** Elements whose content a browser reads as words up to their own end tag. */
const WORDS_ONLY = new Set(['style', 'textarea', 'title', 'script']);

const REFERENCES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  bsol: '\\',
  colon: ':',
  commat: '@',
  gt: '>',
  lpar: '(',
  lt: '<',
  newline: '\n',
  num: '#',
  period: '.',
  quot: '"',
  rpar: ')',
  sol: '/',
  tab: '\t',
};

/** The text with its character references read, as far as they can write an address or a style. */
export function readReferences(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|([a-z]+);)/giu,
    (whole, hex, decimal, name) => {
      if (name !== undefined) return REFERENCES[String(name).toLowerCase()] ?? whole;
      const code = Number.parseInt(hex ?? decimal, hex === undefined ? 10 : 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    },
  );
}

const TAG = /<(\/?)([a-z][^\s/>]*)/iy;
const ATTRIBUTE_NAME = /[\s/]*([^\s/>][^\s/>=]*)/uy;
const VALUE_START = /\s*=\s*/uy;
const BARE_VALUE = /[^\s>]*/uy;
const TAG_END = /[\s/]*>/uy;

interface TagRead {
  readonly attributes: MarkupAttribute[];
  readonly selfClosing: boolean;
  readonly end: number;
}

/** The value after the name of an attribute, empty when it has none, or `null` when its quote never ends. */
function readValue(html: string, at: number): { text: string; end: number } | null {
  VALUE_START.lastIndex = at;
  if (!VALUE_START.test(html)) return { text: '', end: at };
  const from = VALUE_START.lastIndex;
  const quote = html[from];
  if (quote === '"' || quote === "'") {
    const end = html.indexOf(quote, from + 1);
    return end === -1 ? null : { text: html.slice(from + 1, end), end: end + 1 };
  }
  BARE_VALUE.lastIndex = from;
  return { text: BARE_VALUE.exec(html)?.[0] ?? '', end: BARE_VALUE.lastIndex };
}

/** The attributes of the tag whose name ends at `from`, or `null` when the tag never ends. */
function readTag(html: string, from: number): TagRead | null {
  const attributes: MarkupAttribute[] = [];
  let at = from;
  while (at < html.length) {
    TAG_END.lastIndex = at;
    const end = TAG_END.exec(html);
    if (end !== null)
      return {
        attributes,
        selfClosing: end[0].endsWith('/>'),
        end: TAG_END.lastIndex,
      };
    ATTRIBUTE_NAME.lastIndex = at;
    const read = ATTRIBUTE_NAME.exec(html);
    if (read === null) return null;
    const name = read[1] ?? '';
    at = ATTRIBUTE_NAME.lastIndex;
    const value = readValue(html, at);
    if (value === null) return null;
    attributes.push({
      name: name.toLowerCase(),
      value: readReferences(value.text),
      at: at - name.length,
    });
    at = value.end;
  }
  return null;
}

/** Where a comment or another `<!…>` that starts at `at` ends, or -1. */
function declarationEnd(html: string, at: number): number {
  if (!html.startsWith('<!--', at)) {
    const end = html.indexOf('>', at);
    return end === -1 ? -1 : end + 1;
  }
  /* `<!-->` and `<!--->` are whole comments to a browser. */
  const short = /<!--(?:-?>)/y;
  short.lastIndex = at;
  if (short.test(html)) return short.lastIndex;
  const end = /--!?>/g;
  end.lastIndex = at + 4;
  return end.test(html) ? end.lastIndex : -1;
}

/**
 * Reads a piece of HTML the way a browser does, as far as its tags, attributes and the words of `style` go.
 * It never fails: what has no end is a token of its own, and the reading stops there.
 */
export function readMarkup(html: string): MarkupToken[] {
  const tokens: MarkupToken[] = [];
  let at = html.indexOf('<');
  while (at !== -1) {
    TAG.lastIndex = at;
    const tag = TAG.exec(html);
    if (tag === null) {
      if (!/^<[!?/]/.test(html.slice(at, at + 2))) {
        at = html.indexOf('<', at + 1);
        continue;
      }
      const end = declarationEnd(html, at);
      if (end === -1) return [...tokens, { kind: 'endless', what: 'a comment', at }];
      at = html.indexOf('<', end);
      continue;
    }
    const name = (tag[2] ?? '').toLowerCase();
    const read = readTag(html, TAG.lastIndex);
    if (read === null)
      return [...tokens, { kind: 'endless', what: `the tag <${tag[1]}${name}`, at }];
    if (tag[1] === '/') {
      tokens.push({ kind: 'close', name, at });
      at = html.indexOf('<', read.end);
      continue;
    }
    const { attributes, selfClosing } = read;
    tokens.push({ kind: 'open', name, at, attributes, selfClosing });
    let next = read.end;
    if (WORDS_ONLY.has(name) && !selfClosing) {
      const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
      close.lastIndex = next;
      const end = close.exec(html);
      if (end === null) return [...tokens, { kind: 'endless', what: `<${name}>`, at }];
      tokens.push({ kind: 'words', name, at: next, text: html.slice(next, end.index) });
      next = end.index;
    }
    at = html.indexOf('<', next);
  }
  return tokens;
}
