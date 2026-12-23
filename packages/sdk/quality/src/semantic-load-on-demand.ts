import {
  identifierName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';
import {
  isStatement,
  type MarkedCandidate,
  type MarkedHit,
  unexplainedHits,
} from './semantic-marked-hits.ts';

const MARKER = 'load-on-demand';

function holdsImport(node: SemanticNode): boolean {
  return node.type === 'ImportExpression' || semanticChildren(node).some(holdsImport);
}

function collect(
  node: SemanticNode,
  enclosing: readonly number[],
  found: MarkedCandidate[],
): void {
  const statements = isStatement(node) ? [...enclosing, node.start ?? 0] : enclosing;
  if (
    node.type === 'CallExpression' &&
    identifierName(node.callee) === 'loadOnDemand' &&
    Array.isArray(node.arguments) &&
    node.arguments.some((argument) => semanticNode(argument) && holdsImport(argument))
  )
    found.push({ node, statements });
  for (const child of semanticChildren(node)) collect(child, statements, found);
}

/**
 * `loadOnDemand(() => import(…))` with no reason beside it. The wrapper does nothing by itself, so
 * a call to it silences the ban on `import()` whether or not anything is gained by loading late.
 * One reason above a function or a table explains every load inside it: a list of commands that each
 * load their own code has one reason, not one per line.
 */
export function unexplainedLoads(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
): MarkedHit[] {
  const candidates: MarkedCandidate[] = [];
  collect(program, [], candidates);
  return unexplainedHits({
    source,
    comments,
    marker: MARKER,
    candidates,
    detail: `Import it at the top of the file, or say what loading it late gains: // ${MARKER}: <reason>.`,
  });
}
