/** What a style asks for that a mockup may not have: an address, one that cannot be read, or the height of the window. */
export type CssRequest =
  | { readonly kind: 'address'; readonly at: number; readonly address: string }
  | { readonly kind: 'import'; readonly at: number }
  | { readonly kind: 'indirect'; readonly at: number; readonly name: string }
  | { readonly kind: 'window-height'; readonly at: number; readonly length: string };

/** Functions whose string is an address. `url` is one of them when its address is quoted. */
const ADDRESS_FUNCTIONS = new Set([
  'url',
  'src',
  'image',
  'image-set',
  '-webkit-image-set',
  'cross-fade',
  '-webkit-cross-fade',
]);
/** Functions that put a value from elsewhere into the place they stand in. */
const INDIRECT_FUNCTIONS = new Set(['var', 'attr', 'env', 'if']);

/** Units counted from the height of the window: `vh`, `dvh`, `svmin` and their like. */
const WINDOW_HEIGHT_UNIT = /^[sld]?v(?:h|b|min|max)$/;
const NUMBER = /(?:\d*\.)?\d+(?:e[+-]?\d+)?/iy;

const HEX_ESCAPE = /\\([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?/iy;
const NAME_START = /[-_a-z\u0080-\uffff\\]/i;
const NAME_PART = /[-_a-z0-9\u0080-\uffff]/i;
const SPACE = /\s/u;

interface Piece {
  readonly text: string;
  readonly end: number;
}

/** One character at `at`, with its escape read: `\75 rl` is `url` to a browser. */
function character(css: string, at: number): Piece {
  if (css[at] !== '\\') return { text: css[at] ?? '', end: at + 1 };
  HEX_ESCAPE.lastIndex = at;
  const hex = HEX_ESCAPE.exec(css);
  if (hex === null) {
    const next = css[at + 1] ?? '';
    return { text: next === '\n' ? '' : next, end: at + 2 };
  }
  const code = Number.parseInt(hex[1] ?? '', 16);
  const text = code === 0 || code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code);
  return { text, end: HEX_ESCAPE.lastIndex };
}

function readWhile(
  css: string,
  start: number,
  goesOn: (letter: string) => boolean,
): Piece {
  let [text, end] = ['', start];
  while (end < css.length && (css[end] === '\\' || goesOn(css[end] ?? ''))) {
    const read = character(css, end);
    text += read.text;
    end = read.end;
  }
  return { text, end };
}

const nameAt = (css: string, at: number) =>
  readWhile(css, at, (letter) => NAME_PART.test(letter));

function skipSpace(css: string, at: number): number {
  let end = at;
  while (SPACE.test(css[end] ?? '')) end += 1;
  return end;
}

/** The number with its unit at `at`, or `null` when no number stands there. */
function lengthAt(css: string, at: number): (Piece & { unit: string }) | null {
  NUMBER.lastIndex = at;
  const number = NUMBER.exec(css);
  if (number === null) return null;
  const unit = nameAt(css, NUMBER.lastIndex);
  return { text: number[0] + unit.text, end: unit.end, unit: unit.text.toLowerCase() };
}

/**
 * Every address a style asks a browser for, and every length counted from the height of the window. Comments are passed over, escapes are read as a browser reads
 * them, and a string outside of a function that takes an address is only words.
 */
export function cssRequests(css: string): CssRequest[] {
  const found: CssRequest[] = [];
  const functions: string[] = [];
  let at = 0;
  while (at < css.length) {
    const letter = css[at] ?? '';
    const start = at;
    if (css.startsWith('/*', at)) {
      const end = css.indexOf('*/', at + 2);
      at = end === -1 ? css.length : end + 2;
    } else if (letter === '"' || letter === "'") {
      const said = readWhile(css, at + 1, (next) => next !== letter && next !== '\n');
      at = said.end + 1;
      if (ADDRESS_FUNCTIONS.has(functions.at(-1) ?? ''))
        found.push({ kind: 'address', at: start, address: said.text });
    } else if (letter === '@') {
      const rule = nameAt(css, at + 1);
      at = rule.end;
      if (rule.text.toLowerCase() === 'import') found.push({ kind: 'import', at: start });
    } else if (NAME_START.test(letter)) {
      const read = nameAt(css, at);
      const name = read.text.toLowerCase();
      at = read.end;
      if (css[at] !== '(') continue;
      at += 1;
      functions.push(name);
      if (
        INDIRECT_FUNCTIONS.has(name) &&
        functions.some((open) => ADDRESS_FUNCTIONS.has(open))
      )
        found.push({ kind: 'indirect', at: start, name });
      if (name !== 'url') continue;
      at = skipSpace(css, at);
      if (css[at] === '"' || css[at] === "'") continue;
      const bare = readWhile(css, at, (next) => next !== ')');
      at = bare.end;
      found.push({ kind: 'address', at: start, address: bare.text.trim() });
    } else if (letter === '#') {
      at = nameAt(css, at + 1).end;
    } else {
      const length = lengthAt(css, at);
      if (length !== null) {
        at = length.end;
        if (WINDOW_HEIGHT_UNIT.test(length.unit))
          found.push({ kind: 'window-height', at: start, length: length.text });
        continue;
      }
      if (letter === '(') functions.push('');
      if (letter === ')') functions.pop();
      at += 1;
    }
  }
  return found;
}
