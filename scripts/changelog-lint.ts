/**
 * One version is one continuous list.
 *
 * A blank line between two bullets of the same version splits it into several
 * lists: renderers draw separate lists with a gap, and a reader scanning the
 * entry stops at the first gap and misses what follows. The lint is asked about
 * the version being prepared, not about history, which is not rewritten.
 */

/**
 * Line numbers (1-based, in the file) of blank lines that sit between two
 * non-blank lines of the `## <version>` entry. Blank lines around the entry
 * are separators, not splits. An absent entry has none; a missing entry is a
 * different refusal.
 */
export function splitListLines(source: string, version: string): number[] {
  const entry = entryLines(source, version);
  if (!entry) return [];
  const splits: number[] = [];
  for (let index = entry.first; index < entry.end; index += 1) {
    if (entry.lines[index]?.trim() === '') splits.push(index + 1);
  }
  return splits;
}

/** The entry of `version`: its lines from the first bullet to the last, as indices into `lines`. */
function entryLines(
  source: string,
  version: string,
): { lines: string[]; first: number; end: number } | null {
  const lines = source.split('\n');
  const heading = lines.findIndex(
    (line) => line === `## ${version}` || line.startsWith(`## ${version} `),
  );
  if (heading < 0) return null;
  let end = lines.findIndex((line, index) => index > heading && line.startsWith('## '));
  if (end < 0) end = lines.length;
  while (end > heading + 1 && lines[end - 1]?.trim() === '') end -= 1;
  let first = heading + 1;
  while (first < end && lines[first]?.trim() === '') first += 1;
  return { lines, first, end };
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
