import { setJsonMember } from '../json-member.ts';
import type { DependencySection } from './schemas.ts';

function detectNewline(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function detectIndent(text: string): string {
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const match = /^([ \t]+)"/u.exec(line);
    if (match?.[1]) return match[1];
  }
  return '  ';
}

function findRootObjectBounds(text: string): { open: number; close: number } | null {
  const open = text.indexOf('{');
  if (open === -1) return null;
  let depth = 0;
  let inString = false;
  for (let index = open; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (inString) {
      if (character === '\\') {
        index += 1;
        continue;
      }
      if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{' || character === '[') {
      depth += 1;
    } else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) return character === '}' ? { open, close: index } : null;
    }
  }
  return null;
}

function findEmptySectionBounds(
  text: string,
  rootOpen: number,
  section: string,
): { open: number; close: number; lineIndent: string } | null {
  const needle = JSON.stringify(section);
  let depth = 0;
  let inString = false;
  for (let index = rootOpen; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (inString) {
      if (character === '\\') {
        index += 1;
        continue;
      }
      if (character === '"') inString = false;
      continue;
    }
    if (character === '{' || character === '[') {
      depth += 1;
      continue;
    }
    if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) return null;
      continue;
    }
    if (character === '"') {
      if (depth === 1 && text.startsWith(needle, index)) {
        let cursor = index + needle.length;
        while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
        if (text[cursor] === ':') {
          cursor += 1;
          while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
          if (text[cursor] === '{') {
            const open = cursor;
            cursor += 1;
            while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
            if (text[cursor] === '}') {
              const lineStart = text.lastIndexOf('\n', index) + 1;
              const lineIndent = /^[ \t]*/u.exec(text.slice(lineStart, index))?.[0] ?? '';
              return { open, close: cursor, lineIndent };
            }
          }
          return null;
        }
      }
      inString = true;
    }
  }
  return null;
}

function matchesExpectedJson(
  candidate: string,
  expected: Record<string, unknown>,
): boolean {
  try {
    return JSON.stringify(JSON.parse(candidate)) === JSON.stringify(expected);
  } catch {
    // tolerates: malformed candidate text from a surgical splice; rejected in favour of fallback.
    return false;
  }
}

function spliceSectionEntry(input: {
  text: string;
  section: DependencySection | 'overrides';
  name: string;
  spec: string;
  expected: Record<string, unknown>;
}): string | null {
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(input.text);
  } catch {
    // tolerates: invalid JSON manifest text is declined by surgical splice in favour of fallback.
    return null;
  }
  if (typeof parsedRaw !== 'object' || parsedRaw === null || Array.isArray(parsedRaw)) {
    return null;
  }
  const bounds = findRootObjectBounds(input.text);
  if (bounds === null) return null;
  const body = input.text.slice(bounds.open + 1, bounds.close);
  if (body.trim() === '' || !input.text.includes('\n')) return null;

  const newline = detectNewline(input.text);
  const indent = detectIndent(input.text);
  const encodedName = JSON.stringify(input.name);
  const encodedSpec = JSON.stringify(input.spec);

  const emptySection = findEmptySectionBounds(input.text, bounds.open, input.section);
  if (emptySection !== null) {
    const entryIndent = `${emptySection.lineIndent}${indent}`;
    const replacement = `{${newline}${entryIndent}${encodedName}: ${encodedSpec}${newline}${emptySection.lineIndent}}`;
    const candidate = `${input.text.slice(0, emptySection.open)}${replacement}${input.text.slice(emptySection.close + 1)}`;
    return matchesExpectedJson(candidate, input.expected) ? candidate : null;
  }

  /* Never append a second section key when the manifest already declares this section. */
  if (Object.hasOwn(parsedRaw, input.section)) return null;

  const trailing = /\s*$/u.exec(body)?.[0] ?? '';
  const cut = bounds.close - trailing.length;
  const entryIndent = `${indent}${indent}`;
  const inserted = `,${newline}${indent}${JSON.stringify(input.section)}: {${newline}${entryIndent}${encodedName}: ${encodedSpec}${newline}${indent}}`;
  const candidate = `${input.text.slice(0, cut)}${inserted}${input.text.slice(cut)}`;
  return matchesExpectedJson(candidate, input.expected) ? candidate : null;
}

/**
 * Set a single dependency specifier in a package manifest while preserving surrounding
 * formatting (including compact single-line arrays and untouched sections). Falls back to
 * full `JSON.stringify` only when the source cannot be spliced without guessing.
 */
export function updateManifestDependencySpec(input: {
  text: string;
  section: DependencySection | 'overrides';
  name: string;
  spec: string;
  expected: Record<string, unknown>;
}): string {
  const spliced =
    setJsonMember(input.text, input.section, input.name, input.spec, input.expected) ??
    spliceSectionEntry(input);
  if (spliced !== null) return spliced;
  const newline = detectNewline(input.text);
  return `${JSON.stringify(input.expected, null, 2).replaceAll('\n', newline)}${newline}`;
}
