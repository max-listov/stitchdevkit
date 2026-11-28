import { readTextOrNullSync } from '../../src/fs-presence.ts';

/**
 * JSON with comments and trailing commas, which is what both `tsconfig.json` and
 * `biome.json` are in practice and what `JSON.parse` rejects.
 *
 * Stripping runs as a scanner rather than a regex because a comma or a `//`
 * inside a string value must survive untouched.
 */
export function stripJsonc(text: string): string {
  let output = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const character = text[index] ?? '';
    if (inString) {
      output += character;
      if (character === '\\') {
        output += text[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (character === '"') inString = false;
      index += 1;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
      index += 1;
      continue;
    }
    if (character === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (character === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        index += 1;
      }
      index += 2;
      continue;
    }
    if (character === '}' || character === ']') {
      const trimmed = output.replace(/\s+$/u, '');
      if (trimmed.endsWith(',')) output = trimmed.slice(0, -1);
    }
    output += character;
    index += 1;
  }
  return output;
}

/** What a JSONC file says: not there, there but not JSONC, or its value. */
type JsoncRead =
  | { status: 'absent' }
  | { status: 'malformed' }
  | { status: 'ok'; value: unknown };

/**
 * Reads a JSONC file. Absence and malformed text are answers about the file; a file that is
 * there and cannot be read (permissions, I/O) raises with its cause, because a check that
 * reads such a file as "no configuration" passes on a policy it never saw.
 */
export function readJsoncState(path: string): JsoncRead {
  const text = (() => {
    try {
      return readTextOrNullSync(path);
    } catch (cause) {
      throw new Error(`jsonc-file-unreadable: ${path}`, { cause });
    }
  })();
  if (text === null) return { status: 'absent' };
  try {
    const value: unknown = JSON.parse(stripJsonc(text));
    return { status: 'ok', value };
  } catch {
    return { status: 'malformed' };
  }
}

/** The value of a JSONC file, or `null` when it is absent or malformed; an unreadable file raises. */
export function readJsoncFile(path: string): unknown {
  const read = readJsoncState(path);
  return read.status === 'ok' ? read.value : null;
}
