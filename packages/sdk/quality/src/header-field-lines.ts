/**
 * Where a field of a header ends: the index after its last line. Its rows and the text under it are its own,
 * indented or in a list, and so is an empty line between two paragraphs of that text.
 */
export function headerFieldEnd(header: readonly string[], at: number): number {
  let end = at + 1;
  for (let next = end; next < header.length; next += 1) {
    const line = header[next] ?? '';
    if (line.trim() === '') continue;
    if (!/^(?:\s|- )/.test(line)) break;
    end = next + 1;
  }
  return end;
}
