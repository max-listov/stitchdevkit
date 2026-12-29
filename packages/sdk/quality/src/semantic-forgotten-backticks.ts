import {
  memberName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';
import {
  collectDirectLexicalBindings,
  collectHoistedVars,
  collectPatternBindings,
  FUNCTION_NODE_TYPES,
} from './semantic-cjs-dirname-scope.ts';
import {
  isStatement,
  type MarkedCandidate,
  type MarkedHit,
  unexplainedHits,
} from './semantic-marked-hits.ts';

const MARKER = 'not-a-template';
/**
 * The name a placeholder starts with, when what follows it can be JavaScript: the end, a member, a
 * call or an operator between spaces. `${SHELL:-/bin/bash}` and `${files[@]}` are a shell's.
 */
const PLACEHOLDER =
  /\$\{\s*([A-Za-z_$][\w$]*)\s*(?:\}|\?\.|\.|\(|\[(?![@*]\])|(?<=\s)(?:\?\??|\|\||&&|[-+*/%])\s)/g;
/** Calls that look for their first argument in a text: a placeholder there is what they look for. */
const SEARCHING_METHODS = new Set([
  'replace',
  'replaceAll',
  'includes',
  'indexOf',
  'lastIndexOf',
  'startsWith',
  'endsWith',
  'split',
]);
const EQUALITY = new Set(['===', '!==', '==', '!=']);

/** The names a node brings into scope for what is inside it. */
function namesOf(node: SemanticNode): Set<string> {
  const names = new Set<string>();
  if (node.type === 'Program') collectHoistedVars(node.body, names);
  if (FUNCTION_NODE_TYPES.has(node.type)) {
    collectHoistedVars(node.body, names);
    if (Array.isArray(node.params))
      for (const parameter of node.params) collectPatternBindings(parameter, names);
  }
  if (Array.isArray(node.body)) collectDirectLexicalBindings(node.body, names);
  if (node.type === 'SwitchCase' && Array.isArray(node.consequent))
    collectDirectLexicalBindings(node.consequent, names);
  if (node.type === 'CatchClause') collectPatternBindings(node.param, names);
  collectDirectLexicalBindings([node.init, node.left], names);
  return names;
}

/** The children whose text is data of the program: not a key, a type, or a text being looked for. */
function readableChildren(node: SemanticNode): readonly SemanticNode[] {
  if (node.type.startsWith('TSLiteral')) return [];
  if (node.type === 'BinaryExpression' && EQUALITY.has(String(node.operator)))
    return semanticChildren(node).filter((child) => child.type !== 'Literal');
  if (node.type === 'Property' && node.computed !== true && semanticNode(node.value))
    return [node.value];
  if (
    node.type === 'CallExpression' &&
    semanticNode(node.callee) &&
    SEARCHING_METHODS.has(memberName(node.callee) ?? '')
  ) {
    const [sought] = Array.isArray(node.arguments) ? node.arguments : [];
    return semanticChildren(node).filter(
      (child) => child !== sought || child.type !== 'Literal',
    );
  }
  return semanticChildren(node);
}

function collect(
  node: SemanticNode,
  scopes: readonly Set<string>[],
  statementStart: number,
  found: MarkedCandidate[],
): void {
  const start = isStatement(node) ? (node.start ?? statementStart) : statementStart;
  if (
    node.type === 'Literal' &&
    typeof node.value === 'string' &&
    [...node.value.matchAll(PLACEHOLDER)].some(([, name = '']) =>
      scopes.some((scope) => scope.has(name)),
    )
  )
    found.push({ node, statements: [start] });
  const names = namesOf(node);
  const inside = names.size === 0 ? scopes : [...scopes, names];
  for (const child of readableChildren(node)) collect(child, inside, start, found);
}

/**
 * `'${name}'` in ordinary quotes where `name` is a value the line could have read: the backticks were
 * forgotten, and the text shows the placeholder itself. A placeholder whose name is unknown at that
 * place belongs to someone else's language: a shell command, a piece of another program's source.
 */
export function forgottenBackticks(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
): MarkedHit[] {
  const candidates: MarkedCandidate[] = [];
  collect(program, [], 0, candidates);
  return unexplainedHits({
    source,
    comments,
    marker: MARKER,
    candidates,
    detail: `Write it in backticks, or say whose placeholder it is: // ${MARKER}: <reason>.`,
  });
}
