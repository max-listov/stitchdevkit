import { scanMarkdownFences } from '../../../src/markdown-fence.ts';

export interface ChangelogFenceScan {
  readonly prose: boolean[];
  readonly openedInfo: (string | null)[];
  readonly unclosed: boolean;
  readonly unclosedLine: number | null;
}

const INDENTED_FENCE_OPEN_RE = /^(?: {4,}|[ \t]*\t[ \t]*)(`{3,}|~{3,})(.*)$/;
const ANY_FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

export function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function leadingIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

function isClosingIndentedFence(
  line: string,
  open: { char: string; length: number; indent: number },
): boolean {
  let index = 0;
  let indent = 0;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
    indent += line[index] === '\t' ? 4 : 1;
    index += 1;
  }
  if (indent > open.indent + 3) return false;
  let run = 0;
  while (line[index + run] === open.char) run += 1;
  if (run < open.length) return false;
  for (let rest = index + run; rest < line.length; rest += 1) {
    if (line[rest] !== ' ' && line[rest] !== '\t') return false;
  }
  return true;
}

/**
 * CommonMark §4.5 fence scan extended for list-indented fences (4+ spaces or tabs).
 * Delegates directly to `scanMarkdownFences` when no indented fence opener appears.
 */
export function scanChangelogFences(lines: readonly string[]): ChangelogFenceScan {
  const cleanLines = lines.map(stripTrailingCr);
  const hasIndentedFence = cleanLines.some((line) => INDENTED_FENCE_OPEN_RE.test(line));
  if (!hasIndentedFence) {
    const base = scanMarkdownFences(cleanLines);
    let unclosedLine: number | null = null;
    if (base.unclosed) {
      for (let i = base.openedInfo.length - 1; i >= 0; i -= 1) {
        if (base.openedInfo[i] !== null) {
          unclosedLine = i + 1;
          break;
        }
      }
    }
    return {
      prose: base.prose,
      openedInfo: base.openedInfo,
      unclosed: base.unclosed,
      unclosedLine,
    };
  }
  const prose: boolean[] = [];
  const openedInfo: (string | null)[] = [];
  let open: { char: string; length: number; line: number; indent: number } | null = null;
  for (let i = 0; i < cleanLines.length; i += 1) {
    const line = cleanLines[i] ?? '';
    if (open === null) {
      const match = ANY_FENCE_OPEN_RE.exec(line);
      const run = match?.[1];
      const info = match?.[2] ?? '';
      if (run !== undefined && !(run.startsWith('`') && info.includes('`'))) {
        open = {
          char: run[0] ?? '`',
          length: run.length,
          line: i + 1,
          indent: leadingIndentWidth(line),
        };
        prose.push(false);
        openedInfo.push(info.trim());
        continue;
      }
      prose.push(true);
      openedInfo.push(null);
      continue;
    }
    if (isClosingIndentedFence(line, open)) open = null;
    prose.push(false);
    openedInfo.push(null);
  }
  return {
    prose,
    openedInfo,
    unclosed: open !== null,
    unclosedLine: open === null ? null : open.line,
  };
}

export function findInlineCodeClose(
  line: string,
  start: number,
  tickLen: number,
): number {
  let pos = start + tickLen;
  while (pos < line.length) {
    if (line[pos] === '`') {
      let run = 0;
      while (line[pos + run] === '`') run += 1;
      if (run === tickLen) return pos;
      pos += run;
      continue;
    }
    pos += 1;
  }
  return -1;
}

/** Strip HTML comments outside fences and inline code spans while preserving line numbers. */
export function stripHtmlComments(
  lines: readonly string[],
  prose: readonly boolean[],
): { stripped: string[]; commentOnly: Set<number> } {
  const stripped: string[] = [];
  const commentOnly = new Set<number>();
  let inComment = false;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = stripTrailingCr(lines[lineIdx] ?? '');
    if (prose[lineIdx] !== true) {
      stripped.push(line);
      continue;
    }
    let out = '';
    let pos = 0;
    let sawComment = false;
    while (pos < line.length) {
      if (inComment) {
        sawComment = true;
        const close = line.indexOf('-->', pos);
        if (close === -1) {
          pos = line.length;
          break;
        }
        inComment = false;
        pos = close + 3;
        continue;
      }
      if (line[pos] === '\\' && pos + 1 < line.length) {
        out += line.slice(pos, pos + 2);
        pos += 2;
        continue;
      }
      if (line[pos] === '`') {
        let tickLen = 0;
        while (line[pos + tickLen] === '`') tickLen += 1;
        const close = findInlineCodeClose(line, pos, tickLen);
        const end = close === -1 ? pos + tickLen : close + tickLen;
        out += line.slice(pos, end);
        pos = end;
        continue;
      }
      if (line.startsWith('<!--', pos)) {
        sawComment = true;
        inComment = true;
        pos += 4;
        continue;
      }
      out += line[pos] ?? '';
      pos += 1;
    }
    if (sawComment && out.trim() === '' && line.trim() !== '') {
      commentOnly.add(lineIdx);
    }
    stripped.push(out);
  }
  return { stripped, commentOnly };
}

/**
 * Replace HTML comment characters outside fences and inline code spans with
 * same-length spaces so character offsets align 1:1 with the raw lines.
 */
export function maskHtmlComments(
  lines: readonly string[],
  prose: readonly boolean[],
): string[] {
  const masked: string[] = [];
  let inComment = false;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = stripTrailingCr(lines[lineIdx] ?? '');
    if (prose[lineIdx] !== true) {
      masked.push(line);
      continue;
    }
    let out = '';
    let pos = 0;
    while (pos < line.length) {
      if (inComment) {
        const close = line.indexOf('-->', pos);
        if (close === -1) {
          out += ' '.repeat(line.length - pos);
          pos = line.length;
          break;
        }
        out += ' '.repeat(close + 3 - pos);
        inComment = false;
        pos = close + 3;
        continue;
      }
      if (line[pos] === '\\' && pos + 1 < line.length) {
        out += line.slice(pos, pos + 2);
        pos += 2;
        continue;
      }
      if (line[pos] === '`') {
        let tickLen = 0;
        while (line[pos + tickLen] === '`') tickLen += 1;
        const close = findInlineCodeClose(line, pos, tickLen);
        const end = close === -1 ? pos + tickLen : close + tickLen;
        out += line.slice(pos, end);
        pos = end;
        continue;
      }
      if (line.startsWith('<!--', pos)) {
        out += '    ';
        inComment = true;
        pos += 4;
        continue;
      }
      out += line[pos] ?? '';
      pos += 1;
    }
    masked.push(out);
  }
  return masked;
}
