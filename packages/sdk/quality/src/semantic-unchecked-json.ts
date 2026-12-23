import {
  identifierName,
  memberName,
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

const MARKER = 'unchecked-json';
/** What a value nobody checked may be declared as: both leave the reader to check it. */
const HONEST_TYPES = new Set(['TSUnknownKeyword', 'TSAnyKeyword']);
const DECLARING_NODES = new Set(['VariableDeclarator', 'PropertyDefinition']);

/** Whether an expression hands over what `JSON.parse` or an awaited `.json()` returned, unchecked. */
function isUncheckedJson(value: unknown, awaited = false): boolean {
  if (!semanticNode(value)) return false;
  switch (value.type) {
    case 'AwaitExpression':
      return isUncheckedJson(value.argument, true);
    case 'ParenthesizedExpression':
    case 'TSNonNullExpression':
    case 'ChainExpression':
      return isUncheckedJson(value.expression, awaited);
    case 'MemberExpression':
      return isUncheckedJson(value.object);
    case 'LogicalExpression':
      return isUncheckedJson(value.left) || isUncheckedJson(value.right);
    case 'ConditionalExpression':
      return isUncheckedJson(value.consequent) || isUncheckedJson(value.alternate);
    case 'CallExpression': {
      if (!semanticNode(value.callee)) return false;
      const method = memberName(value.callee);
      if (method === 'parse') return identifierName(value.callee.object) === 'JSON';
      return (
        method === 'json' &&
        awaited &&
        Array.isArray(value.arguments) &&
        value.arguments.length === 0
      );
    }
    default:
      return false;
  }
}

function declaredType(node: SemanticNode): string | null {
  const holder = node.type === 'VariableDeclarator' ? node.id : node;
  const annotation = semanticNode(holder) ? holder.typeAnnotation : undefined;
  if (!semanticNode(annotation) || !semanticNode(annotation.typeAnnotation)) return null;
  return annotation.typeAnnotation.type;
}

function collect(
  node: SemanticNode,
  statementStart: number,
  found: MarkedCandidate[],
): void {
  const start = isStatement(node) ? (node.start ?? statementStart) : statementStart;
  if (DECLARING_NODES.has(node.type)) {
    const type = declaredType(node);
    const value = node.type === 'VariableDeclarator' ? node.init : node.value;
    if (type !== null && !HONEST_TYPES.has(type) && isUncheckedJson(value))
      found.push({ node, statements: [start] });
  }
  for (const child of semanticChildren(node)) collect(child, start, found);
}

/**
 * A declared type over a value `JSON.parse` or `response.json()` returned. Both return `any`, so the
 * annotation promises a shape nobody checked, exactly as `as` would.
 */
export function uncheckedJsonTypes(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
): MarkedHit[] {
  const candidates: MarkedCandidate[] = [];
  collect(program, 0, candidates);
  return unexplainedHits({
    source,
    comments,
    marker: MARKER,
    candidates,
    detail: `Declare it unknown and read it through a schema, or say who checked it: // ${MARKER}: <reason>.`,
  });
}
