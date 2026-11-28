/**
 * Fail-closed parser for Apple XML property lists (`<plist><dict>...</dict></plist>`),
 * used to read signed binary entitlements without shelling out to macOS-only tools.
 */

type PlistValue =
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'integer'; readonly nonZero: boolean }
  | { readonly kind: 'real'; readonly value: number }
  | { readonly kind: 'date'; readonly value: string }
  | { readonly kind: 'data'; readonly value: string }
  | { readonly kind: 'array'; readonly items: readonly PlistValue[] }
  | { readonly kind: 'dict'; readonly entries: ReadonlyMap<string, PlistValue> };

const MAX_PLIST_DEPTH = 32;
const TAG_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9:._-]*$/;
const INTEGER_PATTERN = /^[+-]?\d+$/;
const ZERO_INTEGER_PATTERN = /^[+-]?0+$/;

function isWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function decodeXmlEntities(raw: string): string {
  let output = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char !== '&') {
      output += char;
      continue;
    }
    const semicolon = raw.indexOf(';', index + 1);
    if (semicolon < 0) throw new Error('unterminated XML entity');
    const entity = raw.slice(index + 1, semicolon);
    if (entity === 'amp') output += '&';
    else if (entity === 'lt') output += '<';
    else if (entity === 'gt') output += '>';
    else if (entity === 'quot') output += '"';
    else if (entity === 'apos') output += "'";
    else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2);
      if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error(`invalid XML entity: &${entity};`);
      const codePoint = Number.parseInt(hex, 16);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff)
        throw new Error(`invalid XML code point: &${entity};`);
      output += String.fromCodePoint(codePoint);
    } else if (entity.startsWith('#')) {
      const decimal = entity.slice(1);
      if (!/^\d+$/.test(decimal)) throw new Error(`invalid XML entity: &${entity};`);
      const codePoint = Number.parseInt(decimal, 10);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff)
        throw new Error(`invalid XML code point: &${entity};`);
      output += String.fromCodePoint(codePoint);
    } else {
      throw new Error(`unknown XML entity: &${entity};`);
    }
    index = semicolon;
  }
  return output;
}

class PlistParser {
  private readonly text: string;
  private index = 0;

  constructor(xml: string) {
    this.text = xml.startsWith('\uFEFF') ? xml.slice(1) : xml;
  }

  parseRootDict(): Map<string, PlistValue> {
    this.skipProlog();
    const root = this.readOpenTag();
    if (root.name !== 'plist' || root.selfClosing)
      throw new Error('plist root must be a non-empty <plist> element');
    this.skipTrivia();
    const dictTag = this.readOpenTag();
    if (dictTag.name !== 'dict')
      throw new Error(`plist root must contain <dict>, found <${dictTag.name}>`);
    const entries = dictTag.selfClosing
      ? new Map<string, PlistValue>()
      : this.parseDictBody(1);
    this.skipTrivia();
    this.readCloseTag('plist');
    this.skipTrivia();
    if (this.index !== this.text.length)
      throw new Error('unexpected trailing content after </plist>');
    return entries;
  }

  private skipTrivia(): void {
    while (this.index < this.text.length) {
      if (isWhitespace(this.text[this.index])) {
        this.index += 1;
        continue;
      }
      if (this.text.startsWith('<!--', this.index)) {
        const end = this.text.indexOf('-->', this.index + 4);
        if (end < 0) throw new Error('unterminated XML comment');
        this.index = end + 3;
        continue;
      }
      break;
    }
  }

  private skipProlog(): void {
    this.skipTrivia();
    if (this.text.startsWith('<?', this.index)) {
      const end = this.text.indexOf('?>', this.index + 2);
      if (end < 0) throw new Error('unterminated XML declaration');
      this.index = end + 2;
      this.skipTrivia();
    }
    if (this.text.startsWith('<!DOCTYPE', this.index)) {
      this.index += '<!DOCTYPE'.length;
      let quote: string | null = null;
      while (this.index < this.text.length) {
        const char = this.text[this.index];
        this.index += 1;
        if (quote !== null) {
          if (char === quote) quote = null;
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
          continue;
        }
        if (char === '>') {
          this.skipTrivia();
          return;
        }
      }
      throw new Error('unterminated XML DOCTYPE declaration');
    }
  }

  private readOpenTag(): { name: string; selfClosing: boolean } {
    if (this.text[this.index] !== '<') throw new Error('expected opening XML tag');
    if (
      this.text.startsWith('</', this.index) ||
      this.text.startsWith('<!', this.index) ||
      this.text.startsWith('<?', this.index)
    )
      throw new Error('expected opening XML element');
    this.index += 1;
    const nameStart = this.index;
    while (
      this.index < this.text.length &&
      !isWhitespace(this.text[this.index]) &&
      this.text[this.index] !== '>' &&
      this.text[this.index] !== '/'
    )
      this.index += 1;
    const name = this.text.slice(nameStart, this.index);
    if (!TAG_NAME_PATTERN.test(name))
      throw new Error(`invalid XML tag name: ${name || '<empty>'}`);
    while (this.index < this.text.length) {
      while (isWhitespace(this.text[this.index])) this.index += 1;
      if (this.text.startsWith('/>', this.index)) {
        this.index += 2;
        return { name, selfClosing: true };
      }
      if (this.text[this.index] === '>') {
        this.index += 1;
        return { name, selfClosing: false };
      }
      const attrStart = this.index;
      while (
        this.index < this.text.length &&
        !isWhitespace(this.text[this.index]) &&
        this.text[this.index] !== '=' &&
        this.text[this.index] !== '>' &&
        this.text[this.index] !== '/'
      )
        this.index += 1;
      const attrName = this.text.slice(attrStart, this.index);
      if (!TAG_NAME_PATTERN.test(attrName))
        throw new Error(`invalid attribute in <${name}>`);
      while (isWhitespace(this.text[this.index])) this.index += 1;
      if (this.text[this.index] !== '=')
        throw new Error(`attribute ${attrName} in <${name}> needs a value`);
      this.index += 1;
      while (isWhitespace(this.text[this.index])) this.index += 1;
      const quote = this.text[this.index];
      if (quote !== '"' && quote !== "'")
        throw new Error(`attribute ${attrName} in <${name}> must be quoted`);
      this.index += 1;
      const valueEnd = this.text.indexOf(quote, this.index);
      if (valueEnd < 0) throw new Error(`unterminated attribute value in <${name}>`);
      this.index = valueEnd + 1;
    }
    throw new Error(`unterminated opening tag <${name}>`);
  }

  private readCloseTag(expected: string): void {
    if (!this.text.startsWith('</', this.index))
      throw new Error(`expected </${expected}>`);
    this.index += 2;
    const nameStart = this.index;
    while (
      this.index < this.text.length &&
      !isWhitespace(this.text[this.index]) &&
      this.text[this.index] !== '>'
    )
      this.index += 1;
    const name = this.text.slice(nameStart, this.index);
    while (isWhitespace(this.text[this.index])) this.index += 1;
    if (this.text[this.index] !== '>' || name !== expected)
      throw new Error(`expected </${expected}>, found </${name}>`);
    this.index += 1;
  }

  private readTextContent(closingTag: string): string {
    let result = '';
    while (this.index < this.text.length) {
      if (this.text.startsWith('</', this.index)) {
        this.readCloseTag(closingTag);
        return result;
      }
      if (this.text.startsWith('<!--', this.index)) {
        const end = this.text.indexOf('-->', this.index + 4);
        if (end < 0) throw new Error('unterminated XML comment');
        this.index = end + 3;
        continue;
      }
      if (this.text.startsWith('<![CDATA[', this.index)) {
        const end = this.text.indexOf(']]>', this.index + 9);
        if (end < 0) throw new Error('unterminated CDATA section');
        result += this.text.slice(this.index + 9, end);
        this.index = end + 3;
        continue;
      }
      if (this.text[this.index] === '<')
        throw new Error(`unexpected nested element inside <${closingTag}>`);
      const nextTag = this.text.indexOf('<', this.index);
      if (nextTag < 0) throw new Error(`unterminated <${closingTag}> element`);
      result += decodeXmlEntities(this.text.slice(this.index, nextTag));
      this.index = nextTag;
    }
    throw new Error(`unterminated <${closingTag}> element`);
  }

  private parseDictBody(depth: number): Map<string, PlistValue> {
    if (depth > MAX_PLIST_DEPTH) throw new Error('plist nesting exceeds maximum depth');
    const entries = new Map<string, PlistValue>();
    while (true) {
      this.skipTrivia();
      if (this.text.startsWith('</', this.index)) {
        this.readCloseTag('dict');
        return entries;
      }
      const keyTag = this.readOpenTag();
      if (keyTag.name !== 'key' || keyTag.selfClosing)
        throw new Error(`expected <key> inside <dict>, found <${keyTag.name}>`);
      const key = this.readTextContent('key');
      if (key.length === 0) throw new Error('empty <key> inside <dict>');
      if (entries.has(key)) throw new Error(`duplicate key in <dict>: ${key}`);
      this.skipTrivia();
      entries.set(key, this.parseValue(depth + 1));
    }
  }

  private parseArrayBody(depth: number): PlistValue[] {
    if (depth > MAX_PLIST_DEPTH) throw new Error('plist nesting exceeds maximum depth');
    const items: PlistValue[] = [];
    while (true) {
      this.skipTrivia();
      if (this.text.startsWith('</', this.index)) {
        this.readCloseTag('array');
        return items;
      }
      items.push(this.parseValue(depth + 1));
    }
  }

  private parseValue(depth: number): PlistValue {
    if (depth > MAX_PLIST_DEPTH) throw new Error('plist nesting exceeds maximum depth');
    const tag = this.readOpenTag();
    if (tag.name === 'true' || tag.name === 'false') {
      if (!tag.selfClosing) {
        this.skipTrivia();
        this.readCloseTag(tag.name);
      }
      return { kind: 'boolean', value: tag.name === 'true' };
    }
    if (tag.name === 'string') {
      return {
        kind: 'string',
        value: tag.selfClosing ? '' : this.readTextContent('string'),
      };
    }
    if (tag.name === 'integer') {
      if (tag.selfClosing) throw new Error('empty <integer> value');
      const trimmed = this.readTextContent('integer').trim();
      if (!INTEGER_PATTERN.test(trimmed))
        throw new Error(`invalid <integer> value: ${trimmed}`);
      return { kind: 'integer', nonZero: !ZERO_INTEGER_PATTERN.test(trimmed) };
    }
    if (tag.name === 'real') {
      if (tag.selfClosing) throw new Error('empty <real> value');
      const trimmed = this.readTextContent('real').trim();
      const value = Number(trimmed);
      if (trimmed.length === 0 || !Number.isFinite(value))
        throw new Error(`invalid <real> value: ${trimmed}`);
      return { kind: 'real', value };
    }
    if (tag.name === 'date') {
      if (tag.selfClosing) throw new Error('empty <date> value');
      return { kind: 'date', value: this.readTextContent('date').trim() };
    }
    if (tag.name === 'data') {
      return {
        kind: 'data',
        value: tag.selfClosing ? '' : this.readTextContent('data').trim(),
      };
    }
    if (tag.name === 'array') {
      return {
        kind: 'array',
        items: tag.selfClosing ? [] : this.parseArrayBody(depth),
      };
    }
    if (tag.name === 'dict') {
      return {
        kind: 'dict',
        entries: tag.selfClosing ? new Map() : this.parseDictBody(depth),
      };
    }
    throw new Error(`unexpected plist value element: <${tag.name}>`);
  }
}

/** Parses an XML plist whose root value is a `<dict>`, failing closed on malformed XML. */
export function parsePlistDict(xml: string): Map<string, PlistValue> {
  return new PlistParser(xml).parseRootDict();
}

/** Whether a top-level entitlement value grants the capability (`<false/>` and empty containers do not). */
export function isPlistEntitlementGranted(value: PlistValue | undefined): boolean {
  if (!value) return false;
  switch (value.kind) {
    case 'boolean':
      return value.value;
    case 'string':
      return value.value.length > 0;
    case 'integer':
      return value.nonZero;
    case 'real':
      return value.value !== 0;
    case 'date':
      return value.value.length > 0;
    case 'data':
      return value.value.length > 0;
    case 'array':
      return value.items.length > 0;
    case 'dict':
      return value.entries.size > 0;
  }
}
