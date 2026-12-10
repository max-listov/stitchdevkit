export type TsTokenKind = 'ident' | 'string' | 'number' | 'punct';

export interface TsToken {
  readonly kind: TsTokenKind;
  readonly text: string;
  readonly value?: string;
  readonly start: number;
  readonly end: number;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
]);

const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ':',
  ';',
  '=',
  '=>',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
]);

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function canPrecedeRegex(prev: TsToken | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.text);
  if (prev.kind === 'punct') return REGEX_PRECEDING_PUNCT.has(prev.text);
  return false;
}

function decodeQuotedString(raw: string): string {
  const quote = raw[0];
  let out = '';
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i] ?? '';
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1] ?? '';
    i += 1;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === '\\') out += '\\';
    else if (next === quote) out += quote;
    else out += next;
  }
  return out;
}

function scanQuoted(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

function scanTemplate(source: string, start: number): { end: number; simple: boolean } {
  let i = start + 1;
  let simple = true;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') return { end: i + 1, simple };
    if (ch === '$' && source[i + 1] === '{') {
      simple = false;
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const inner = source[i];
        if (inner === "'" || inner === '"') {
          i = scanQuoted(source, i, inner);
          continue;
        }
        if (inner === '`') {
          i = scanTemplate(source, i).end;
          continue;
        }
        if (inner === '{') depth += 1;
        else if (inner === '}') depth -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return { end: source.length, simple };
}

function scanRegex(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i += 1;
      while (i < source.length && isIdentStart(source[i] ?? '')) i += 1;
      return i;
    }
    i += 1;
  }
  return source.length;
}

/** Validate TypeScript syntax using Bun's built-in transpiler (works inside compiled single-file binaries). */
export function isValidTypeScriptSource(source: string): boolean {
  const withoutShebang = source.startsWith('#!')
    ? source.replace(/^#![^\n]*/u, '')
    : source;
  try {
    new Bun.Transpiler({ loader: 'ts' }).transformSync(withoutShebang);
    return true;
  } catch {
    // tolerates: invalid TypeScript syntax returns false so callers refuse to mutate broken files.
    return false;
  }
}

/** Tokenize TypeScript source with exact character offsets and no native parser dependency. */
export function tokenizeTypeScript(source: string): TsToken[] {
  const tokens: TsToken[] = [];
  let i = 0;
  if (source.startsWith('#!')) {
    const newline = source.indexOf('\n');
    i = newline === -1 ? source.length : newline + 1;
  }

  while (i < source.length) {
    const ch = source[i] ?? '';
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      i = close === -1 ? source.length : close + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = scanQuoted(source, i, ch);
      const text = source.slice(i, end);
      tokens.push({
        kind: 'string',
        text,
        value: decodeQuotedString(text),
        start: i,
        end,
      });
      i = end;
      continue;
    }
    if (ch === '`') {
      const { end, simple } = scanTemplate(source, i);
      const text = source.slice(i, end);
      if (simple) {
        tokens.push({
          kind: 'string',
          text,
          value: decodeQuotedString(text),
          start: i,
          end,
        });
      } else {
        tokens.push({ kind: 'punct', text, start: i, end });
      }
      i = end;
      continue;
    }
    if (ch === '/' && canPrecedeRegex(tokens[tokens.length - 1])) {
      const end = scanRegex(source, i);
      tokens.push({ kind: 'punct', text: source.slice(i, end), start: i, end });
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < source.length && isIdentPart(source[end] ?? '')) end += 1;
      tokens.push({ kind: 'ident', text: source.slice(i, end), start: i, end });
      i = end;
      continue;
    }
    if (isDigit(ch)) {
      let end = i + 1;
      while (
        end < source.length &&
        (isIdentPart(source[end] ?? '') || source[end] === '.')
      ) {
        end += 1;
      }
      tokens.push({ kind: 'number', text: source.slice(i, end), start: i, end });
      i = end;
      continue;
    }
    if (source.startsWith('...', i)) {
      tokens.push({ kind: 'punct', text: '...', start: i, end: i + 3 });
      i += 3;
      continue;
    }
    if (source.startsWith('=>', i)) {
      tokens.push({ kind: 'punct', text: '=>', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', text: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

const CLOSE_FOR: Record<string, string> = { '{': '}', '[': ']', '(': ')' };

/** Find the index of the matching closing delimiter (`}`, `]`, `)`) for `tokens[openIndex]`. */
export function matchingCloseIndex(
  tokens: readonly TsToken[],
  openIndex: number,
): number {
  const open = tokens[openIndex];
  if (open?.kind !== 'punct') return -1;
  const closeText = CLOSE_FOR[open.text];
  if (closeText === undefined) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.kind !== 'punct') continue;
    if (token.text === open.text) depth += 1;
    else if (token.text === closeText) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export interface ObjectPropertySpan {
  readonly key: string | null;
  readonly isSpread: boolean;
  readonly tokenStart: number;
  readonly tokenEnd: number;
  readonly valueTokenStart: number;
  readonly valueTokenEnd: number;
  readonly charStart: number;
  readonly charEnd: number;
}

/** Parse direct properties of an object literal starting at `openBraceIndex` (`{`). */
export function parseObjectProperties(
  tokens: readonly TsToken[],
  openBraceIndex: number,
): ObjectPropertySpan[] | null {
  const closeIndex = matchingCloseIndex(tokens, openBraceIndex);
  if (closeIndex === -1) return null;
  const props: ObjectPropertySpan[] = [];
  let cursor = openBraceIndex + 1;

  while (cursor < closeIndex) {
    const startToken = tokens[cursor];
    if (!startToken) break;
    if (startToken.kind === 'punct' && startToken.text === ',') {
      cursor += 1;
      continue;
    }

    const entryStart = cursor;
    let entryEnd = cursor;
    let depth = 0;
    while (entryEnd < closeIndex) {
      const tok = tokens[entryEnd];
      if (!tok) break;
      if (tok.kind === 'punct') {
        if (tok.text === '{' || tok.text === '[' || tok.text === '(') depth += 1;
        else if (tok.text === '}' || tok.text === ']' || tok.text === ')') depth -= 1;
        else if (tok.text === ',' && depth === 0) break;
      }
      entryEnd += 1;
    }

    const lastToken = tokens[entryEnd - 1];
    if (!lastToken) break;
    if (startToken.kind === 'punct' && startToken.text === '...') {
      props.push({
        key: null,
        isSpread: true,
        tokenStart: entryStart,
        tokenEnd: entryEnd,
        valueTokenStart: entryStart + 1,
        valueTokenEnd: entryEnd,
        charStart: startToken.start,
        charEnd: lastToken.end,
      });
    } else {
      const second = tokens[entryStart + 1];
      if (
        (startToken.kind === 'ident' || startToken.kind === 'string') &&
        second?.kind === 'punct' &&
        second.text === ':'
      ) {
        const key =
          startToken.kind === 'string' ? (startToken.value ?? null) : startToken.text;
        props.push({
          key,
          isSpread: false,
          tokenStart: entryStart,
          tokenEnd: entryEnd,
          valueTokenStart: entryStart + 2,
          valueTokenEnd: entryEnd,
          charStart: startToken.start,
          charEnd: lastToken.end,
        });
      } else if (startToken.kind === 'ident' && entryEnd === entryStart + 1) {
        // Shorthand property `{ managedApplicationRelease }`.
        props.push({
          key: startToken.text,
          isSpread: false,
          tokenStart: entryStart,
          tokenEnd: entryEnd,
          valueTokenStart: entryStart,
          valueTokenEnd: entryEnd,
          charStart: startToken.start,
          charEnd: lastToken.end,
        });
      } else {
        props.push({
          key: null,
          isSpread: false,
          tokenStart: entryStart,
          tokenEnd: entryEnd,
          valueTokenStart: entryStart,
          valueTokenEnd: entryEnd,
          charStart: startToken.start,
          charEnd: lastToken.end,
        });
      }
    }

    cursor = entryEnd < closeIndex ? entryEnd + 1 : closeIndex;
  }

  return props;
}

export interface ArrayElementSpan {
  readonly tokenStart: number;
  readonly tokenEnd: number;
  readonly charStart: number;
  readonly charEnd: number;
}

/** Parse direct elements of an array literal starting at `openBracketIndex` (`[`). */
export function parseArrayElements(
  tokens: readonly TsToken[],
  openBracketIndex: number,
): ArrayElementSpan[] | null {
  const closeIndex = matchingCloseIndex(tokens, openBracketIndex);
  if (closeIndex === -1) return null;
  const elements: ArrayElementSpan[] = [];
  let cursor = openBracketIndex + 1;

  while (cursor < closeIndex) {
    const startToken = tokens[cursor];
    if (!startToken) break;
    if (startToken.kind === 'punct' && startToken.text === ',') {
      cursor += 1;
      continue;
    }
    let end = cursor;
    let depth = 0;
    while (end < closeIndex) {
      const tok = tokens[end];
      if (!tok) break;
      if (tok.kind === 'punct') {
        if (tok.text === '{' || tok.text === '[' || tok.text === '(') depth += 1;
        else if (tok.text === '}' || tok.text === ']' || tok.text === ')') depth -= 1;
        else if (tok.text === ',' && depth === 0) break;
      }
      end += 1;
    }
    const lastToken = tokens[end - 1];
    if (lastToken) {
      elements.push({
        tokenStart: cursor,
        tokenEnd: end,
        charStart: startToken.start,
        charEnd: lastToken.end,
      });
    }
    cursor = end < closeIndex ? end + 1 : closeIndex;
  }

  return elements;
}
