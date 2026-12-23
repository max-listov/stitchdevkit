import {
  lineOf,
  type SemanticNode,
  type SourceComment,
  snippetAt,
} from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';

export interface MarkedHit {
  readonly line: number;
  readonly snippet: string;
  readonly detail: string;
}

/** An expression a rule refuses, with the starts of the statements whose comment may explain it. */
export interface MarkedCandidate {
  readonly node: SemanticNode;
  readonly statements: readonly number[];
}

/** Whether a comment above the node belongs to it: a statement or a declaration, never a bare block. */
export function isStatement(node: SemanticNode): boolean {
  return node.type !== 'BlockStatement' && /(?:Statement|Declaration)$/.test(node.type);
}

/**
 * The candidates no `// <marker>: <reason>` explains, and the markers that explain none. A reason
 * left behind after its code went would otherwise wait there to excuse the next line written under it.
 */
export function unexplainedHits(input: {
  source: string;
  comments: readonly SourceComment[];
  marker: string;
  candidates: readonly MarkedCandidate[];
  detail: string;
}): MarkedHit[] {
  const { source, comments, candidates } = input;
  const pattern = new RegExp(`^[\\s*]*${input.marker}\\s*:\\s*\\S`);
  const used = new Set<number>();
  const hits: MarkedHit[] = [];
  for (const { node, statements } of candidates) {
    const start = node.start ?? 0;
    const end = node.end ?? start;
    const reasons = [undefined, ...statements]
      .flatMap((statement) => attachedComments(source, comments, start, end, statement))
      .filter((comment) => pattern.test(comment.value));
    for (const reason of reasons) used.add(reason.start);
    if (reasons.length === 0)
      hits.push({
        line: lineOf(source, start),
        snippet: snippetAt(source, start, end),
        detail: input.detail,
      });
  }
  for (const comment of comments)
    if (pattern.test(comment.value) && !used.has(comment.start))
      hits.push({
        line: lineOf(source, comment.start),
        snippet: snippetAt(source, comment.start, comment.end),
        detail: `This // ${input.marker}: reason explains nothing here: remove it.`,
      });
  return hits;
}
