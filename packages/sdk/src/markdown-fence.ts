/**
 * CommonMark fenced code block masking for Markdown line readers.
 *
 * Shared across task bodies, vocabulary inspection, epoch journals and backlog
 * prose scanning so every reader agrees on which lines are prose and which are
 * samples inside code fences. Free of runtime-specific imports so browser-safe
 * entrypoints can share it.
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function isClosingFence(line: string, open: { char: string; length: number }): boolean {
  let index = 0;
  while (index < 3 && line.charCodeAt(index) === 0x20) index += 1;
  let run = 0;
  while (line.charAt(index + run) === open.char) run += 1;
  if (run < open.length) return false;
  for (let rest = index + run; rest < line.length; rest += 1) {
    const code = line.charCodeAt(rest);
    if (code !== 0x20 && code !== 0x09) return false;
  }
  return true;
}

/**
 * The lines that are prose, by CommonMark's fence rules.
 *
 * A fence closes only on a run of the same character at least as long as the
 * one that opened it, so a four-backtick block quoting a three-backtick one is
 * one block. Trailing `\r` is stripped on each line so CRLF files match LF files.
 */
export function proseMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let open: { char: string; length: number } | null = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (open === null) {
      const match = FENCE_OPEN.exec(line);
      const run = match?.[1];
      if (
        run !== undefined &&
        !(run.startsWith('`') && (match?.[2] ?? '').includes('`'))
      ) {
        open = { char: run.charAt(0), length: run.length };
        mask.push(false);
        continue;
      }
      mask.push(true);
      continue;
    }
    if (isClosingFence(line, open)) open = null;
    mask.push(false);
  }
  return mask;
}
