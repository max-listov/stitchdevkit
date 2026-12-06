import { z } from 'zod';
import { scanMarkdownFences } from '../../../src/markdown-fence.ts';

export interface ChangelogFenceScan {
  readonly prose: boolean[];
  readonly openedInfo: (string | null)[];
  readonly unclosed: boolean;
  readonly unclosedLine: number | null;
}

export interface ParsedInlineLink {
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly rawDestinationStart: number;
  readonly rawDestinationEnd: number;
  readonly rawTarget: string;
  readonly angleBracketed: boolean;
}

export interface ExtractedRelativeLink {
  readonly line: number;
  readonly label: string;
  readonly rawTarget: string;
  readonly path: string;
  readonly anchor: string;
  readonly rootRelative: boolean;
}

export interface TopLevelHeading {
  readonly index: number;
  readonly line: number;
  readonly version: string;
  readonly date: string | null;
}

export interface ScannedBulletItem {
  readonly line: number;
  readonly text: string;
}

export interface ScannedSubsection {
  readonly heading: string;
  readonly line: number;
  readonly body: string;
  readonly items: ScannedBulletItem[];
}

export const SUBSECTION_HEADING_RE = /^###(?:[ \t]+(.*?))?[ \t]*$/;
export const AREA_HEADING_RE = /^####(?:[ \t]+(.*?))?[ \t]*$/;
export const TOP_BULLET_RE = /^[-*][ \t]+(.*)$/;
export const SUB_BULLET_RE = /^[ \t]+[-*][ \t]+/;

const INDENTED_FENCE_OPEN_RE = /^(?: {4,}|[ \t]*\t[ \t]*)(`{3,}|~{3,})(.*)$/;
const ANY_FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const VERSION_HEADING_RE = /^##[ \t]+(?:\[([^\]\s]+)\](?:\([^)]*\))?|([^\s[\]()]+))(.*)$/;
const ISO_DATE_IN_HEADING_RE = /(?:^|[\s—–(-])(\d{4}-\d{2}-\d{2})(?=$|[\s)—–-])/;
const PLACEHOLDER_ONLY_RE =
  /^(?:todo|tbd|wip|tba|pending|none|n\/a|placeholder|coming soon|\.\.\.|…)[.!\s]*$/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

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

function findInlineCodeClose(line: string, start: number, tickLen: number): number {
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

function scanLinkDestination(
  line: string,
  openParenIndex: number,
): {
  rawDestinationStart: number;
  rawDestinationEnd: number;
  rawTarget: string;
  angleBracketed: boolean;
  closeParen: number;
} | null {
  let pos = openParenIndex + 1;
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
  if (pos >= line.length) return null;
  let rawDestinationStart = pos;
  let rawDestinationEnd = pos;
  let rawTarget = '';
  let angleBracketed = false;
  if (line[pos] === '<') {
    angleBracketed = true;
    pos += 1;
    const innerStart = pos;
    while (pos < line.length && line[pos] !== '>') {
      if (line[pos] === '\\' && pos + 1 < line.length) pos += 2;
      else pos += 1;
    }
    if (line[pos] !== '>') return null;
    rawTarget = line.slice(innerStart, pos);
    pos += 1;
    rawDestinationEnd = pos;
  } else {
    rawDestinationStart = pos;
    let depth = 0;
    while (pos < line.length) {
      const ch = line[pos];
      if (ch === '\\' && pos + 1 < line.length) {
        pos += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t') break;
      if (ch === '(') {
        depth += 1;
        pos += 1;
        continue;
      }
      if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
        pos += 1;
        continue;
      }
      pos += 1;
    }
    rawDestinationEnd = pos;
    rawTarget = line.slice(rawDestinationStart, rawDestinationEnd);
  }
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
  if (line[pos] === '"' || line[pos] === "'") {
    const quote = line[pos];
    pos += 1;
    while (pos < line.length && line[pos] !== quote) {
      if (line[pos] === '\\' && pos + 1 < line.length) pos += 2;
      else pos += 1;
    }
    if (line[pos] !== quote) return null;
    pos += 1;
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
  }
  if (line[pos] !== ')') return null;
  return {
    rawDestinationStart,
    rawDestinationEnd,
    rawTarget: rawTarget.trim(),
    angleBracketed,
    closeParen: pos,
  };
}

/** Inline-code-aware parser for inline `[label](target)` markdown links on a single prose line. */
export function scanMarkdownLinksOnLine(
  line: string,
  lineNumber: number,
): ParsedInlineLink[] {
  const links: ParsedInlineLink[] = [];
  let pos = 0;
  while (pos < line.length) {
    if (line[pos] === '\\') {
      pos += 2;
      continue;
    }
    if (line[pos] === '`') {
      let tickLen = 0;
      while (line[pos + tickLen] === '`') tickLen += 1;
      const close = findInlineCodeClose(line, pos, tickLen);
      pos = close === -1 ? pos + tickLen : close + tickLen;
      continue;
    }
    if (line[pos] === '[' && (pos === 0 || line[pos - 1] !== '!')) {
      const labelStart = pos + 1;
      let cursor = labelStart;
      let bracketDepth = 1;
      while (cursor < line.length && bracketDepth > 0) {
        const ch = line[cursor];
        if (ch === '\\') {
          cursor += 2;
          continue;
        }
        if (ch === '`') {
          let tickLen = 0;
          while (line[cursor + tickLen] === '`') tickLen += 1;
          const close = findInlineCodeClose(line, cursor, tickLen);
          cursor = close === -1 ? cursor + tickLen : close + tickLen;
          continue;
        }
        if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth -= 1;
        cursor += 1;
      }
      if (bracketDepth === 0 && line[cursor] === '(') {
        const dest = scanLinkDestination(line, cursor);
        if (dest !== null) {
          links.push({
            line: lineNumber,
            start: pos,
            end: dest.closeParen + 1,
            label: line.slice(labelStart, cursor - 1),
            rawDestinationStart: dest.rawDestinationStart,
            rawDestinationEnd: dest.rawDestinationEnd,
            rawTarget: dest.rawTarget,
            angleBracketed: dest.angleBracketed,
          });
          pos = dest.closeParen + 1;
          continue;
        }
      }
    }
    pos += 1;
  }
  return links;
}

export function classifyRelativeTarget(
  rawTarget: string,
): { path: string; query: string; anchor: string; rootRelative: boolean } | null {
  if (rawTarget.length === 0) return null;
  if (rawTarget.startsWith('#') || rawTarget.startsWith('//')) return null;
  if (URI_SCHEME_RE.test(rawTarget)) return null;
  const hashIndex = rawTarget.indexOf('#');
  const beforeHash = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
  const anchor = hashIndex === -1 ? '' : rawTarget.slice(hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  const filePath = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : beforeHash.slice(queryIndex);
  if (filePath.length === 0) return null;
  return {
    path: filePath,
    query,
    anchor,
    rootRelative: filePath.startsWith('/'),
  };
}

export function extractLinksWithOffset(
  lines: readonly string[],
  prose: readonly boolean[],
  lineOffset: number,
): ExtractedRelativeLink[] {
  const result: ExtractedRelativeLink[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (prose[i] !== true) continue;
    const line = stripTrailingCr(lines[i] ?? '');
    for (const link of scanMarkdownLinksOnLine(line, lineOffset + i + 1)) {
      const classified = classifyRelativeTarget(link.rawTarget);
      if (classified === null) continue;
      result.push({
        line: link.line,
        label: link.label,
        rawTarget: link.rawTarget,
        path: classified.path,
        anchor: classified.anchor,
        rootRelative: classified.rootRelative,
      });
    }
  }
  return result;
}

export function scanTopLevelHeadings(
  lines: readonly string[],
  prose: readonly boolean[],
): TopLevelHeading[] {
  const headings: TopLevelHeading[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (prose[i] !== true) continue;
    const line = stripTrailingCr(lines[i] ?? '');
    const match = VERSION_HEADING_RE.exec(line);
    if (match === null) continue;
    const version = match[1] ?? match[2];
    if (version === undefined) continue;
    const rest = match[3] ?? '';
    const dateMatch = ISO_DATE_IN_HEADING_RE.exec(rest);
    const rawDate = dateMatch?.[1] ?? null;
    const date =
      rawDate !== null && z.iso.date().safeParse(rawDate).success ? rawDate : null;
    headings.push({ index: i, line: i + 1, version, date });
  }
  return headings;
}

export function parseSubsectionsAndItems(
  sectionLines: readonly string[],
  strippedLines: readonly string[],
  sectionProse: readonly boolean[],
  lineOffset: number,
): {
  preambleLines: readonly { line: number; text: string; prose: boolean }[];
  sections: ScannedSubsection[];
  emptySubsectionHeadingLines: number[];
  emptyAreaHeadingLines: number[];
} {
  const preambleLines: { line: number; text: string; prose: boolean }[] = [];
  const rawSections: {
    heading: string;
    line: number;
    bodyLines: string[];
    items: ScannedBulletItem[];
  }[] = [];
  const emptySubsectionHeadingLines: number[] = [];
  const emptyAreaHeadingLines: number[] = [];
  let current: {
    heading: string;
    line: number;
    bodyLines: string[];
    items: ScannedBulletItem[];
  } | null = null;
  let activeBullet: { line: number; lines: string[] } | null = null;

  const flushBullet = () => {
    if (current !== null && activeBullet !== null) {
      current.items.push({
        line: activeBullet.line,
        text: activeBullet.lines.join('\n').trim(),
      });
    }
    activeBullet = null;
  };

  for (let i = 0; i < sectionLines.length; i += 1) {
    const fileLine = lineOffset + i + 1;
    const raw = stripTrailingCr(sectionLines[i] ?? '');
    const stripped = strippedLines[i] ?? '';
    const isProse = sectionProse[i] === true;
    if (isProse) {
      const subMatch = SUBSECTION_HEADING_RE.exec(stripped);
      if (subMatch !== null) {
        flushBullet();
        const headingText = (subMatch[1] ?? '').trim();
        if (headingText.length === 0) emptySubsectionHeadingLines.push(fileLine);
        else {
          current = { heading: headingText, line: fileLine, bodyLines: [], items: [] };
          rawSections.push(current);
        }
        continue;
      }
      const areaMatch = AREA_HEADING_RE.exec(stripped);
      if (areaMatch !== null) {
        flushBullet();
        if ((areaMatch[1] ?? '').trim().length === 0)
          emptyAreaHeadingLines.push(fileLine);
        if (current !== null) current.bodyLines.push(raw);
        else preambleLines.push({ line: fileLine, text: stripped, prose: true });
        continue;
      }
    }
    if (current === null) {
      preambleLines.push({ line: fileLine, text: stripped, prose: isProse });
      continue;
    }
    current.bodyLines.push(raw);
    if (isProse) {
      const topBullet = TOP_BULLET_RE.exec(stripped);
      if (topBullet !== null) {
        flushBullet();
        activeBullet = { line: fileLine, lines: [topBullet[1] ?? ''] };
        continue;
      }
      if (activeBullet !== null) {
        if (stripped.trim() === '' || /^[ \t]+\S/.test(stripped))
          activeBullet.lines.push(raw);
        else flushBullet();
      }
    } else if (activeBullet !== null) {
      activeBullet.lines.push(raw);
    }
  }
  flushBullet();

  return {
    preambleLines,
    sections: rawSections.map((sec) => ({
      heading: sec.heading,
      line: sec.line,
      body: sec.bodyLines.join('\n').trim(),
      items: sec.items,
    })),
    emptySubsectionHeadingLines,
    emptyAreaHeadingLines,
  };
}

export function hasSubstantiveContent(
  sectionBody: string,
  sectionProse: readonly boolean[],
  openedInfo: readonly (string | null)[],
): boolean {
  const lines = sectionBody.split('\n');
  let insideReleaseTasks = false;
  const meaningful: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (sectionProse[i] === false) {
      if (openedInfo[i] === 'release-tasks') {
        insideReleaseTasks = true;
        continue;
      }
      if (insideReleaseTasks) continue;
      if ((lines[i] ?? '').trim() !== '') meaningful.push((lines[i] ?? '').trim());
      continue;
    }
    insideReleaseTasks = false;
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed !== '') meaningful.push(trimmed);
  }
  if (meaningful.length === 0) return false;
  return !PLACEHOLDER_ONLY_RE.test(meaningful.join('\n').replace(/^[-*][ \t]*/, ''));
}

export function subsectionHasContent(body: string): boolean {
  const lines = body.split('\n');
  const fences = scanChangelogFences(lines);
  const { stripped } = stripHtmlComments(lines, fences.prose);
  for (let i = 0; i < stripped.length; i += 1) {
    const line = (stripped[i] ?? '').trim();
    if (line === '') continue;
    if (fences.prose[i] === true && AREA_HEADING_RE.test(line)) continue;
    return true;
  }
  return false;
}
