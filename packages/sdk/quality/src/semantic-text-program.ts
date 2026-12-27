import {
  memberName,
  type SemanticNode,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';

/** A piece of a text, with the literal it is written in. */
interface TextPiece {
  readonly text: string;
  readonly node: SemanticNode | null;
}

export interface WrittenText {
  readonly pieces: readonly TextPiece[];
  readonly text: string;
}

/** A text as the source writes it: once, or once for each branch of a condition inside it. */
interface TextInSource {
  readonly variants: readonly WrittenText[];
  /** The values it is filled with. They may hold texts of their own. */
  readonly values: readonly SemanticNode[];
}

/**
 * What stands for a value that only the run knows, so that a program around it still parses: a name, or
 * a string where the value is written out as one, as in `import … from ${JSON.stringify(file)}`.
 */
function unknown(node: unknown): TextPiece {
  const isQuoted =
    semanticNode(node) &&
    node.type === 'CallExpression' &&
    semanticNode(node.callee) &&
    memberName(node.callee) === 'stringify';
  return { text: isQuoted ? '"__value"' : '__value', node: null };
}

function elements(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function joinedArray(
  node: SemanticNode,
): { items: SemanticNode; between: string } | null {
  if (node.type !== 'CallExpression' || !semanticNode(node.callee)) return null;
  const { callee } = node;
  if (callee.type !== 'MemberExpression' || !semanticNode(callee.property)) return null;
  if (callee.property.name !== 'join' || !semanticNode(callee.object)) return null;
  if (callee.object.type !== 'ArrayExpression') return null;
  const [separator] = elements(node.arguments);
  const between = semanticNode(separator) ? separator.value : ',';
  return typeof between === 'string' ? { items: callee.object, between } : null;
}

/** The pieces of a text written in the source, or `null` for an expression that is no text by its form. */
function piecesOf(node: unknown, branch: 'consequent' | 'alternate'): TextPiece[] | null {
  if (!semanticNode(node)) return null;
  if (node.type === 'Literal')
    return typeof node.value === 'string' ? [{ text: node.value, node }] : null;
  if (node.type === 'TemplateLiteral') {
    const holes = elements(node.expressions);
    return elements(node.quasis).flatMap((quasi, index) => {
      if (!semanticNode(quasi)) return [];
      const { value } = quasi;
      const cooked =
        typeof value === 'object' && value !== null && 'cooked' in value
          ? value.cooked
          : '';
      const piece = { text: typeof cooked === 'string' ? cooked : '', node: quasi };
      return index < holes.length
        ? [piece, ...(piecesOf(holes[index], branch) ?? [unknown(holes[index])])]
        : [piece];
    });
  }
  if (node.type === 'ConditionalExpression') return piecesOf(node[branch], branch);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const [left, right] = [piecesOf(node.left, branch), piecesOf(node.right, branch)];
    return left || right
      ? [...(left ?? [unknown(node.left)]), ...(right ?? [unknown(node.right)])]
      : null;
  }
  const joined = joinedArray(node);
  if (!joined) return null;
  return elements(joined.items.elements).flatMap((item, index) => [
    ...(index === 0 ? [] : [{ text: joined.between, node: null }]),
    ...(piecesOf(item, branch) ?? [unknown(item)]),
  ]);
}

function valuesOf(node: SemanticNode): SemanticNode[] {
  if (node.type === 'Literal') return [];
  if (!piecesOf(node, 'consequent') && !piecesOf(node, 'alternate')) return [node];
  const joined = joinedArray(node);
  const parts = joined
    ? elements(joined.items.elements).filter(semanticNode)
    : node.type === 'TemplateLiteral'
      ? elements(node.expressions).filter(semanticNode)
      : semanticChildren(node);
  return parts.flatMap(valuesOf);
}

/**
 * The text an expression writes out: a string, a template, a sum of them, an array joined at once. Its
 * parts are read together, because a line of a program means something only among the others. A value
 * from elsewhere is a name in its place. `null` for an expression that is no text by its form.
 */
export function textInSource(node: SemanticNode): TextInSource | null {
  const [first, second] = (['consequent', 'alternate'] as const).map((branch) => {
    const pieces = piecesOf(node, branch);
    return pieces ? { pieces, text: pieces.map(({ text }) => text).join('') } : null;
  });
  const variants = [first, second?.text === first?.text ? null : second].flatMap(
    (variant) => (variant ? [variant] : []),
  );
  return variants.length === 0 ? null : { variants, values: valuesOf(node) };
}
