/**
 * Changelog bullet-list and language checks for the version being prepared.
 *
 * A blank line between two sibling top-level bullets splits one list into several:
 * renderers draw separate lists with a gap, and a reader scanning the entry stops at
 * the first gap. Keep a Changelog 2.0.0 `### ` sections and `#### <Area>` subheadings
 * are allowed, as are blank lines around headings, `**Who must act:**` paragraphs,
 * fenced code blocks, and indented sub-bullets. The lint is asked about the version
 * being prepared, not about history, which is not rewritten.
 */

const ANY_FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const SUBSECTION_HEADING_RE = /^###[ \t]+\S/;
const HEADING_RE = /^#{3,6}(?:[ \t]|$)/;
const TOP_BULLET_RE = /^[-*][ \t]+/;
const SUB_BULLET_RE = /^[ \t]+[-*][ \t]+/;

function isClosingFence(line: string, open: { char: string; length: number }): boolean {
  let index = 0;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
  let run = 0;
  while (line[index + run] === open.char) run += 1;
  if (run < open.length) return false;
  for (let rest = index + run; rest < line.length; rest += 1) {
    if (line[rest] !== ' ' && line[rest] !== '\t') return false;
  }
  return true;
}

function scanProse(lines: readonly string[]): boolean[] {
  const prose: boolean[] = [];
  let open: { char: string; length: number } | null = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (open === null) {
      const match = ANY_FENCE_OPEN_RE.exec(line);
      const run = match?.[1];
      const info = match?.[2] ?? '';
      if (run !== undefined && !(run.startsWith('`') && info.includes('`'))) {
        open = { char: run[0] ?? '`', length: run.length };
        prose.push(false);
        continue;
      }
      prose.push(true);
      continue;
    }
    if (isClosingFence(line, open)) open = null;
    prose.push(false);
  }
  return prose;
}

function matchesVersionHeading(line: string, version: string): boolean {
  if (!line.startsWith('## ')) return false;
  const rest = line.slice(3).trimStart();
  if (
    rest === version ||
    rest.startsWith(`${version} `) ||
    rest.startsWith(`${version}(`)
  )
    return true;
  if (
    rest === `[${version}]` ||
    rest.startsWith(`[${version}] `) ||
    rest.startsWith(`[${version}](`)
  ) {
    return true;
  }
  return false;
}

/**
 * Line numbers (1-based, in the file) of blank lines that split the `## <version>` entry.
 *
 * Supports both Keep a Changelog 2.0.0 entries (`### ` sections and `#### <Area>` subheadings,
 * with optional summary paragraph, `**Who must act:**` paragraphs, fenced code blocks and
 * indented sub-bullets) and legacy flat bullet lists (one optional leading summary paragraph
 * followed by a single blank line before one continuous bullet list). Blank lines directly
 * between sibling top-level bullets are splits. Blank lines around the entry are separators,
 * not splits. An absent entry has none; a missing entry is a different refusal.
 */
export function splitListLines(source: string, version: string): number[] {
  const entry = entryLines(source, version);
  if (!entry) return [];
  const hasSubsections = entry.lines
    .slice(entry.first, entry.end)
    .some(
      (line, idx) =>
        entry.prose[entry.first + idx] === true && SUBSECTION_HEADING_RE.test(line),
    );

  if (hasSubsections) {
    return splitStructuredEntryLines(entry);
  }

  let listStart = entry.first;
  const firstLine = entry.lines[entry.first] ?? '';
  if (!TOP_BULLET_RE.test(firstLine)) {
    let cursor = entry.first;
    while (
      cursor < entry.end &&
      entry.lines[cursor]?.trim() !== '' &&
      !TOP_BULLET_RE.test(entry.lines[cursor] ?? '')
    ) {
      cursor += 1;
    }
    if (
      cursor < entry.end &&
      entry.lines[cursor]?.trim() === '' &&
      TOP_BULLET_RE.test(entry.lines[cursor + 1] ?? '')
    ) {
      listStart = cursor + 1;
    }
  }
  const splits: number[] = [];
  for (let index = listStart; index < entry.end; index += 1) {
    if (entry.prose[index] !== true) continue;
    if (entry.lines[index]?.trim() === '') splits.push(index + 1);
  }
  return splits;
}

function splitStructuredEntryLines(entry: {
  lines: string[];
  prose: boolean[];
  first: number;
  end: number;
}): number[] {
  const splits: number[] = [];
  let lastKind:
    | 'none'
    | 'heading'
    | 'prose'
    | 'top-bullet-simple'
    | 'top-bullet-rich'
    | 'sub-bullet'
    | 'fence' = 'none';
  let pendingBlanks: number[] = [];

  for (let index = entry.first; index < entry.end; index += 1) {
    const line = entry.lines[index] ?? '';
    if (entry.prose[index] !== true) {
      lastKind = 'fence';
      pendingBlanks = [];
      continue;
    }
    if (line.trim() === '') {
      pendingBlanks.push(index + 1);
      continue;
    }
    if (HEADING_RE.test(line)) {
      lastKind = 'heading';
      pendingBlanks = [];
      continue;
    }
    if (SUB_BULLET_RE.test(line)) {
      lastKind = 'sub-bullet';
      pendingBlanks = [];
      continue;
    }
    if (TOP_BULLET_RE.test(line)) {
      if (pendingBlanks.length > 0 && lastKind === 'top-bullet-simple') {
        splits.push(...pendingBlanks);
      }
      lastKind = 'top-bullet-simple';
      pendingBlanks = [];
      continue;
    }
    if (/^[ \t]+\S/.test(line)) {
      if (pendingBlanks.length > 0 && lastKind === 'top-bullet-simple') {
        lastKind = 'top-bullet-rich';
      } else if (
        lastKind !== 'top-bullet-simple' &&
        lastKind !== 'top-bullet-rich' &&
        lastKind !== 'sub-bullet' &&
        lastKind !== 'fence'
      ) {
        lastKind = 'prose';
      }
      pendingBlanks = [];
      continue;
    }
    lastKind = 'prose';
    pendingBlanks = [];
  }
  return splits;
}

/** The entry of `version`: its lines from the first content line to the last, as indices into `lines`. */
function entryLines(
  source: string,
  version: string,
): { lines: string[]; prose: boolean[]; first: number; end: number } | null {
  const lines = source
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const prose = scanProse(lines);
  const heading = lines.findIndex(
    (line, index) => prose[index] === true && matchesVersionHeading(line, version),
  );
  if (heading < 0) return null;
  let end = lines.findIndex(
    (line, index) => index > heading && prose[index] === true && line.startsWith('## '),
  );
  if (end < 0) end = lines.length;
  while (end > heading + 1 && lines[end - 1]?.trim() === '') end -= 1;
  let first = heading + 1;
  while (first < end && lines[first]?.trim() === '') first += 1;
  return { lines, prose, first, end };
}

/**
 * The changelog is written in English, like the package's code and the names of its API, and a
 * release carries its entry into the notes a consumer reads. The one way an entry leaves English
 * here is by slipping into the language this repository's working notes are kept in, so that is
 * what is looked for: line numbers (1-based) of the entry's lines that carry Cyrillic letters.
 * Asked about the version being prepared, not about history, and not about the package's other
 * documents.
 */
export function cyrillicListLines(source: string, version: string): number[] {
  const entry = entryLines(source, version);
  if (!entry) return [];
  const cyrillic: number[] = [];
  for (let index = entry.first; index < entry.end; index += 1) {
    if (/[\u0400-\u04FF]/.test(entry.lines[index] ?? '')) cyrillic.push(index + 1);
  }
  return cyrillic;
}
