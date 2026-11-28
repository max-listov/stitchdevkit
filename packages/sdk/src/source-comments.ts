import path from 'node:path';

/**
 * A file's code with its comments removed, for checks that read source as text.
 *
 * A scanner that greps a source file finds its comments first. The release
 * boundary must not pin a suite version, and the check for that read the whole
 * file — so a consumer who fixed a changed signature and wrote down which
 * version changed it got `release boundary still names version 0.21.1`. The
 * rule is right and the reading was wrong: in code a version number is a pin
 * that will go stale, in a comment it is a fact about history, and removing it
 * removes the only thing that dated the explanation.
 *
 * Comments are dropped and everything else is kept verbatim, so a caller still
 * decides what a match means. Positions are not preserved: a block comment
 * collapses to one space, which is what separates the tokens it stood between.
 */
type CommentSyntax = 'javascript' | 'hash' | 'none';

const JAVASCRIPT_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.json5',
  '.jsonc',
]);

const HASH_EXTENSIONS = new Set([
  '.yml',
  '.yaml',
  '.sh',
  '.bash',
  '.zsh',
  '.toml',
  '.ini',
  '.conf',
  '.cfg',
  '.properties',
]);

/** Files whose whole name carries the syntax, since they have no extension. */
const HASH_FILENAMES = new Set(['.env', '.gitignore', '.dockerignore', 'Dockerfile']);

/**
 * Which comment syntax a file uses, or none when this module cannot say.
 *
 * An unknown extension keeps the whole text. That is the conservative answer:
 * a caller then reads a comment as code, which is the behaviour that existed
 * before this module — never the reverse, where an unrecognised file would
 * quietly stop being searched.
 */
function commentSyntax(file: string): CommentSyntax {
  const extension = path.extname(file).toLowerCase();
  if (JAVASCRIPT_EXTENSIONS.has(extension)) return 'javascript';
  if (HASH_EXTENSIONS.has(extension)) return 'hash';
  const name = path.basename(file);
  if (HASH_FILENAMES.has(name) || name.startsWith('Dockerfile.')) return 'hash';
  if (name.startsWith('.env.')) return 'hash';
  return 'none';
}

/** Index just past a quoted span opened at `start` with `quote`. */
function endOfQuoted(source: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

/**
 * Index just past a regular-expression literal opened at `start`.
 *
 * A regex is scanned rather than skipped over because `/[/*]/` would otherwise
 * open a block comment and swallow the code after it — a version in real code
 * would then go unreported, which is the failure direction that stays silent.
 */
function endOfRegex(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '\n') return index;
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return index + 1;
    index += 1;
  }
  return source.length;
}

/** After these, a `/` divides; after anything else it opens a regex. */
const DIVISION_FOLLOWS = /[\w$)\]}]/u;

function withoutJavaScriptComments(source: string): string {
  const kept: string[] = [];
  /*
   * Templates nest: `${`${x}`}` re-enters code inside a string, so the mode is
   * a stack of brace depths rather than a flag.
   */
  const openTemplates: number[] = [];
  let inTemplate = false;
  let braceDepth = 0;
  let regexAllowed = true;
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? '';
    if (inTemplate) {
      if (char === '\\') {
        kept.push(source.slice(index, index + 2));
        index += 2;
        continue;
      }
      if (char === '`') {
        inTemplate = false;
        regexAllowed = false;
      } else if (char === '$' && source[index + 1] === '{') {
        openTemplates.push(braceDepth);
        braceDepth += 1;
        inTemplate = false;
        regexAllowed = true;
        kept.push('${');
        index += 2;
        continue;
      }
      kept.push(char);
      index += 1;
      continue;
    }
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2);
      index = close === -1 ? source.length : close + 2;
      /* One space: the comment stood between two tokens and still separates them. */
      kept.push(' ');
      continue;
    }
    if (char === '"' || char === "'") {
      const end = endOfQuoted(source, index, char);
      kept.push(source.slice(index, end));
      index = end;
      regexAllowed = false;
      continue;
    }
    if (char === '`') {
      kept.push(char);
      index += 1;
      inTemplate = true;
      continue;
    }
    if (char === '/' && regexAllowed) {
      const end = endOfRegex(source, index);
      kept.push(source.slice(index, end));
      index = end;
      regexAllowed = false;
      continue;
    }
    if (char === '{') braceDepth += 1;
    if (char === '}') {
      braceDepth -= 1;
      if (openTemplates.at(-1) === braceDepth) {
        openTemplates.pop();
        inTemplate = true;
      }
    }
    kept.push(char);
    index += 1;
    if (!/\s/u.test(char)) regexAllowed = !DIVISION_FOLLOWS.test(char);
  }
  return kept.join('');
}

function withoutHashComments(source: string): string {
  return source
    .split('\n')
    .map((line) => {
      let quote: string | null = null;
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        if (char === '\\') {
          index += 1;
          continue;
        }
        if (quote) {
          if (char === quote) quote = null;
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
          continue;
        }
        if (char === '#') return line.slice(0, index);
      }
      return line;
    })
    .join('\n');
}

export function codeWithoutComments(file: string, source: string): string {
  const syntax = commentSyntax(file);
  if (syntax === 'javascript') return withoutJavaScriptComments(source);
  if (syntax === 'hash') return withoutHashComments(source);
  return source;
}
