/**
 * Change one member of a JSON object and leave every other byte alone.
 *
 * The updater used to write `JSON.stringify(next, null, 2)` over the consumer's
 * `package.json`. That is correct JSON and a wholesale reformat: an array short
 * enough to sit on one line comes back expanded, so `"workspaces": ["packages/*"]`
 * became three lines. The consumer's own formatter — shipped by this same suite —
 * then rejected the file, and the first thing a project did after a successful
 * upgrade was fix the formatting of a tool that had just told it everything was
 * fine.
 *
 * The updater changes one dependency specifier, or one script. Rewriting the
 * whole document to do that is the defect; the fix is to edit the span that
 * actually changes.
 */

/** Where a member's value sits in the text, and how its object is indented. */
interface MemberSpan {
  memberStart: number;
  valueStart: number;
  valueEnd: number;
}

/**
 * Walk one JSON value and return the index just past it.
 *
 * A scanner rather than a regex for the reason `stripJsonc` is one: a brace, a
 * bracket or a comma inside a string must survive untouched, and only reading
 * the string as a string can tell the difference.
 */
function endOfValue(text: string, start: number): number {
  let index = start;
  let depth = 0;
  let inString = false;
  while (index < text.length) {
    const character = text[index] ?? '';
    if (inString) {
      if (character === '\\') {
        index += 2;
        continue;
      }
      if (character === '"') inString = false;
      index += 1;
      continue;
    }
    if (character === '"') {
      inString = true;
      index += 1;
      continue;
    }
    if (character === '{' || character === '[') depth += 1;
    else if (character === '}' || character === ']') {
      if (depth === 0) return index;
      depth -= 1;
      if (depth === 0) return index + 1;
    } else if (
      depth === 0 &&
      (character === ',' || character === '\n' || character === '\r')
    ) {
      return index;
    }
    index += 1;
  }
  return index;
}

/** The span of `"key"`'s value inside the object beginning at `objectStart`. */
function memberSpan(text: string, objectStart: number, key: string): MemberSpan | null {
  const needle = JSON.stringify(key);
  let index = objectStart;
  let depth = 0;
  let inString = false;
  while (index < text.length) {
    const character = text[index] ?? '';
    if (inString) {
      if (character === '\\') {
        index += 2;
        continue;
      }
      if (character === '"') inString = false;
      index += 1;
      continue;
    }
    if (character === '{' || character === '[') {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) return null;
      index += 1;
      continue;
    }
    if (character === '"') {
      /* Only an object key of this object (immediately followed by `:`), never a string value or nested key. */
      if (depth === 1 && text.startsWith(needle, index)) {
        let cursor = index + needle.length;
        while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
        if (text[cursor] === ':') {
          let valueStart = cursor + 1;
          while (valueStart < text.length && /\s/u.test(text[valueStart] ?? '')) {
            valueStart += 1;
          }
          return {
            memberStart: index,
            valueStart,
            valueEnd: endOfValue(text, valueStart),
          };
        }
      }
      inString = true;
      index += 1;
      continue;
    }
    index += 1;
  }
  return null;
}

/** Where the object held by a top-level `"section"` member begins. */
function sectionStart(text: string, section: string): number | null {
  const open = text.indexOf('{');
  if (open === -1) return null;
  const span = memberSpan(text, open, section);
  if (!span) return null;
  return text[span.valueStart] === '{' ? span.valueStart : null;
}

/**
 * Set `section.key` to `value`, preserving the rest of the document byte for byte.
 *
 * Returns `null` when the edit cannot be made without guessing — a section that
 * is not there, a shape the scanner does not recognise, or a result that does
 * not parse back to what the caller asked for. The caller then falls back to a
 * full re-serialisation, which is correct and merely unlovely. The parse-back
 * check is what makes the splice safe to reach for: it cannot produce a
 * different document than intended, only decline to produce one.
 */
export function setJsonMember(
  text: string,
  section: string,
  key: string,
  value: string,
  expected: unknown,
): string | null {
  const start = sectionStart(text, section);
  if (start === null) return null;
  const encoded = JSON.stringify(value);
  const existing = memberSpan(text, start, key);
  const next = existing
    ? text.slice(0, existing.valueStart) + encoded + text.slice(existing.valueEnd)
    : insertMember(text, start, key, encoded);
  if (next === null) return null;
  try {
    if (JSON.stringify(JSON.parse(next)) !== JSON.stringify(expected)) return null;
  } catch {
    // tolerates: text the edit left unparsable; the edit is refused (null) and the document is not written.
    return null;
  }
  return next;
}

/**
 * Add a member the object does not have yet, in the object's own layout.
 *
 * The indentation is copied from the last member rather than assumed, because
 * the whole point is not to impose this program's idea of formatting on a file
 * it does not own. An empty object is declined: there is no local layout to
 * copy, and inventing one is the thing being avoided.
 */
function insertMember(
  text: string,
  objectStart: number,
  key: string,
  encoded: string,
): string | null {
  const objectEnd = endOfValue(text, objectStart) - 1;
  if (text[objectEnd] !== '}') return null;
  const body = text.slice(objectStart + 1, objectEnd);
  if (body.trim() === '') return null;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = /^[ \t]*/u.exec(body.slice(body.indexOf('\n') + 1))?.[0] ?? '';
  /*
   * The whole run, not the last line of it: cutting after the newline puts the
   * comma on a line of its own and leaves the closing brace trailing the new
   * member. What goes back untouched is exactly the whitespace that separated
   * the last member from the brace.
   */
  const trailing = /\s*$/u.exec(body)?.[0] ?? '';
  const cut = objectEnd - trailing.length;
  return `${text.slice(0, cut)},${newline}${indent}${JSON.stringify(key)}: ${encoded}${text.slice(cut)}`;
}
