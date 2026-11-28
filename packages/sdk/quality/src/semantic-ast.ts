/** The parser boundary: rules inspect only named fields they understand. */
export interface SemanticNode {
  type: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
}

export interface SourceComment {
  readonly type: 'Line' | 'Block';
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index++) {
    if (source[index] === '\n') line++;
  }
  return line;
}

export function snippetAt(source: string, start: number, end: number): string {
  return source
    .slice(start, Math.min(end, start + 120))
    .replace(/\s+/g, ' ')
    .trim();
}

export function semanticNode(value: unknown): value is SemanticNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

export function semanticChildren(node: SemanticNode): SemanticNode[] {
  return Object.values(node).flatMap((value) =>
    Array.isArray(value)
      ? value.filter(semanticNode)
      : semanticNode(value)
        ? [value]
        : [],
  );
}

export function identifierName(value: unknown): string | undefined {
  return semanticNode(value) &&
    value.type === 'Identifier' &&
    typeof value.name === 'string'
    ? value.name
    : undefined;
}

export function memberName(node: SemanticNode): string | undefined {
  if (node.type !== 'MemberExpression' || !semanticNode(node.property)) return undefined;
  return node.computed === true
    ? typeof node.property.value === 'string'
      ? node.property.value
      : undefined
    : identifierName(node.property);
}
