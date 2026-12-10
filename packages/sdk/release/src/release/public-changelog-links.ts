import { findInlineCodeClose, stripTrailingCr } from './public-changelog-fences.ts';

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
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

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

const GITHUB_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export function isValidGithubSlug(slug: string): boolean {
  if (!GITHUB_SLUG_RE.test(slug)) return false;
  const [owner, repo] = slug.split('/');
  return (
    owner !== undefined &&
    repo !== undefined &&
    owner !== '.' &&
    owner !== '..' &&
    repo !== '.' &&
    repo !== '..'
  );
}
