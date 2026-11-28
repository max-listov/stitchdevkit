import { parseSync } from 'oxc-parser';

interface AstNode {
  type: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function literalSpecifier(
  node: unknown,
): { value: string; start: number; end: number } | null {
  if (!isNode(node)) return null;
  const value = Reflect.get(node, 'value');
  if (node.type !== 'Literal' && node.type !== 'StringLiteral') return null;
  if (typeof value !== 'string') return null;
  return { value, start: node.start ?? 0, end: node.end ?? 0 };
}

export interface SourceSpecifier {
  value: string;
  start: number;
  end: number;
  /** `import type` / `export type`: erased before anything is installed. */
  typeOnly: boolean;
  /** `import('…')`: loaded when the code runs, not when the module loads. */
  dynamic: boolean;
}

function collectSpecifiers(node: unknown, found: SourceSpecifier[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectSpecifiers(child, found);
    return;
  }
  if (!isNode(node)) return;
  if (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportNamedDeclaration' ||
    node.type === 'ExportAllDeclaration' ||
    node.type === 'ImportExpression' ||
    node.type === 'TSImportType'
  ) {
    const source = literalSpecifier(node.source);
    /*
     * Only a declaration-level `type` keyword erases the statement. An inline
     * `import { type A }` still emits the import, so it stays a runtime edge.
     */
    if (source) {
      found.push({
        ...source,
        typeOnly:
          Reflect.get(node, 'importKind') === 'type' ||
          Reflect.get(node, 'exportKind') === 'type' ||
          node.type === 'TSImportType',
        dynamic: node.type === 'ImportExpression',
      });
    }
  }
  if (node.type === 'TSExternalModuleReference') {
    const source = literalSpecifier(node.expression);
    if (source) found.push({ ...source, typeOnly: false, dynamic: false });
  }
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    if (isNode(callee) && callee.type === 'Identifier' && callee.name === 'require') {
      const argument = Array.isArray(node.arguments) ? node.arguments[0] : undefined;
      const source = literalSpecifier(argument);
      if (source) found.push({ ...source, typeOnly: false, dynamic: false });
    }
  }
  /* TS `import type { X } from 'pkg'` parses as ImportDeclaration: covered. */
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    collectSpecifiers(node[key], found);
  }
}

/** Literal module edges, including type-only imports, without interpreting comments or strings. */
export function moduleSpecifiers(file: string, source: string): SourceSpecifier[] {
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0)
    throw new AggregateError(parsed.errors, `Module syntax is invalid: ${file}`);
  const found: SourceSpecifier[] = [];
  collectSpecifiers(parsed.program, found);
  return found;
}
