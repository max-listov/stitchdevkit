import type { SourceComment } from './semantic-ast.ts';

function lineBounds(
  source: string,
  offset: number,
): { lineStart: number; lineEnd: number } {
  const clamped = Math.max(0, Math.min(offset, source.length));
  const prevNewline = clamped === 0 ? -1 : source.lastIndexOf('\n', clamped - 1);
  const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
  const nextNewline = source.indexOf('\n', clamped);
  const lineEnd = nextNewline === -1 ? source.length : nextNewline;
  return { lineStart, lineEnd };
}

function commentBody(comment: SourceComment): string {
  return comment.value.replace(/^\s*\*+/, '').trim();
}

/**
 * Collects standalone comments forming an uninterrupted comment block immediately above
 * `offset`, stopping at any blank line or line containing code (so unrelated trailing
 * comments on earlier statements never excuse the current expression).
 */
function precedingStandaloneComments(
  source: string,
  comments: readonly SourceComment[],
  offset: number,
): SourceComment[] {
  const { lineStart } = lineBounds(source, offset);
  let boundary = lineStart;
  const collected: SourceComment[] = [];
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index];
    if (comment === undefined || comment.end > boundary) continue;
    const between = source.slice(comment.end, boundary);
    if (!/^[ \t\r\n]*$/.test(between)) break;
    const newlineCount = between.split('\n').length - 1;
    if (newlineCount > 1) break;
    const { lineStart: commentLineStart } = lineBounds(source, comment.start);
    if (source.slice(commentLineStart, comment.start).trim().length > 0) break;
    if (commentBody(comment).length > 0) collected.push(comment);
    boundary = comment.start;
  }
  return collected;
}

/**
 * Comments genuinely attached to an expression span `[anchorStart, anchorEnd]` (and optionally
 * its enclosing statement header `statementStart`):
 * - inline comments strictly inside `[anchorStart, anchorEnd]`,
 * - trailing comments on the same line after `anchorStart`,
 * - an uninterrupted standalone comment block immediately above `anchorStart` (or `statementStart`
 *   when `statementStart` is provided for wrapped declarations like `export const S =\n z.strictObject(...)`).
 */
export function attachedComments(
  source: string,
  comments: readonly SourceComment[],
  anchorStart: number,
  anchorEnd: number,
  statementStart?: number,
): SourceComment[] {
  const { lineStart: startLineStart } = lineBounds(source, anchorStart);
  const { lineEnd: endLineEnd } = lineBounds(source, anchorEnd);
  const seen = new Set<number>();
  const result: SourceComment[] = [];
  const push = (comment: SourceComment) => {
    if (commentBody(comment).length === 0 || seen.has(comment.start)) return;
    seen.add(comment.start);
    result.push(comment);
  };
  for (const comment of comments) {
    if (comment.start >= anchorStart && comment.end <= anchorEnd) {
      push(comment);
    } else if (comment.start >= anchorStart && comment.start <= endLineEnd) {
      push(comment);
    } else if (
      comment.type === 'Block' &&
      statementStart !== undefined &&
      comment.start >= Math.max(statementStart, startLineStart) &&
      comment.end <= anchorStart
    ) {
      push(comment);
    }
  }
  for (const comment of precedingStandaloneComments(source, comments, anchorStart)) {
    push(comment);
  }
  if (statementStart !== undefined && statementStart !== anchorStart) {
    for (const comment of precedingStandaloneComments(source, comments, statementStart)) {
      push(comment);
    }
  }
  return result;
}
