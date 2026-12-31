/*
 * Swift is read here without a parser: a rule about a call needs to know what is code, what is a
 * comment and what is text in quotes, and nothing about types.
 */

export interface SwiftComment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SwiftSource {
  readonly text: string;
  /** The text with comments and the words of string literals blanked: every place in it stays where it was. */
  readonly code: string;
  readonly comments: readonly SwiftComment[];
}

const STRING_START = /(#*)("""|")/y;
const REGEX_START = /(#+)\//y;
/** `/…/` on one line. Where a value may begin it is a regular expression, elsewhere a division. */
const SHORT_REGEX = /\/(?![\s/*])(?:\\.|[^\\\n/])+\//y;
const VALUE_MAY_BEGIN = /(?:^|[([{,;:=!&|?]|\breturn)\s*$/;

/** Code inside `\(…)` of a string is code, so a string and code are read by turns. */
class SwiftReader {
  private at = 0;
  private readonly units: string[];
  readonly comments: SwiftComment[] = [];

  constructor(private readonly text: string) {
    this.units = text.split('');
  }

  read(): SwiftSource {
    while (this.at < this.text.length) this.readCode(false);
    return { text: this.text, code: this.units.join(''), comments: this.comments };
  }

  private blank(from: number, to: number): void {
    for (let index = from; index < to; index += 1)
      if (this.units[index] !== '\n') this.units[index] = ' ';
  }

  private next(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    return pattern.exec(this.text);
  }

  /** To the end of the file, or past the `)` that ends an interpolation. */
  private readCode(inString: boolean): void {
    let depth = 0;
    while (this.at < this.text.length) {
      if (this.readShortRegex()) continue;
      if (this.text.startsWith('//', this.at)) this.readLineComment();
      else if (this.text.startsWith('/*', this.at)) this.readBlockComment();
      else if (!this.readLiteral()) {
        const unit = this.text[this.at];
        this.at += 1;
        if (unit === '(') depth += 1;
        if (unit !== ')') continue;
        if (inString && depth === 0) return;
        depth -= 1;
      }
    }
  }

  private keepComment(start: number): void {
    this.comments.push({
      start,
      end: this.at,
      text: this.text.slice(start + 2, this.at),
    });
    this.blank(start, this.at);
  }

  private readLineComment(): void {
    const start = this.at;
    const end = this.text.indexOf('\n', start);
    this.at = end === -1 ? this.text.length : end;
    this.keepComment(start);
  }

  /** Block comments of Swift lie in each other. */
  private readBlockComment(): void {
    const start = this.at;
    let depth = 0;
    do {
      if (this.text.startsWith('/*', this.at)) depth += 1;
      else if (this.text.startsWith('*/', this.at)) depth -= 1;
      else {
        this.at += 1;
        continue;
      }
      this.at += 2;
    } while (depth > 0 && this.at < this.text.length);
    this.keepComment(start);
  }

  private readShortRegex(): boolean {
    const regex = this.next(SHORT_REGEX)?.[0];
    const line = this.text.lastIndexOf('\n', this.at - 1) + 1;
    if (regex === undefined || !VALUE_MAY_BEGIN.test(this.text.slice(line, this.at)))
      return false;
    this.blank(this.at + 1, this.at + regex.length - 1);
    this.at += regex.length;
    return true;
  }

  private readLiteral(): boolean {
    const string = this.next(STRING_START);
    if (string !== null) {
      const [opening, hashes = '', quotes = '"'] = string;
      this.at += opening.length;
      this.readString(hashes, quotes);
      return true;
    }
    const regex = this.next(REGEX_START);
    if (regex === null) return false;
    const [opening, hashes = ''] = regex;
    const end = this.text.indexOf(`/${hashes}`, this.at + opening.length);
    if (end === -1) return false;
    this.blank(this.at + opening.length, end);
    this.at = end + opening.length;
    return true;
  }

  private readString(hashes: string, quotes: string): void {
    const backslash = `\\${hashes}`;
    while (this.at < this.text.length) {
      if (this.text.startsWith(`${quotes}${hashes}`, this.at)) {
        this.at += quotes.length + hashes.length;
        return;
      }
      /* A string of one line that nobody closed ends with its line. */
      if (quotes === '"' && this.text[this.at] === '\n') return;
      const isEscape = this.text.startsWith(backslash, this.at);
      const past = this.at + (isEscape ? backslash.length + 1 : 1);
      const isCode = isEscape && this.text[past - 1] === '(';
      this.blank(this.at, isCode ? past - 1 : past);
      this.at = past;
      if (isCode) this.readCode(true);
    }
  }
}

export function readSwiftSource(text: string): SwiftSource {
  return new SwiftReader(text).read();
}
