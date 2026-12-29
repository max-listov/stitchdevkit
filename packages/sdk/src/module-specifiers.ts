import { type ParseResult, parseSync } from 'oxc-parser';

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

/**
 * Text of a file whose edges the parser's module record does not hold: a `require` call, a type
 * written as `import('…')`, an edge inside a `declare module` or a namespace, a re-export of no names
 * (`export {} from '…'`), a comment between a keyword and what it applies to.
 */
const EDGE_OUTSIDE_MODULE_RECORD =
  /\brequire\b|\\u|\bimport\s*\(|\b(?:module|namespace|global)\b[^;=]*\{|\bexport\s*(?:type\s*)?\{[\s,]*\}|\b(?:import|export|type)\s*\/[/*]/u;

/** `import type` as a modifier, and not as the name of a default import (`import type from '…'`). */
const TYPE_IMPORT = /^import\s+type\b(?!\s*(?:,|from\s*['"]))/u;
const TYPE_EXPORT = /^export\s+type\b/u;

/**
 * The edges of the parser's own module record, read without building the syntax tree in JavaScript.
 * An imported name exported by a later statement (`import { a } from 'x'; export { a }`) is recorded
 * as an export from `x`: the place of the specifier says it is the edge of the import.
 */
function recordedSpecifiers(
  record: ParseResult['module'],
  source: string,
): SourceSpecifier[] {
  const found = new Map<number, SourceSpecifier>();
  const add = (
    request: { value: string; start: number; end: number },
    typeOnly: boolean,
  ) => {
    if (!found.has(request.start))
      found.set(request.start, {
        value: request.value,
        start: request.start,
        end: request.end,
        typeOnly,
        dynamic: false,
      });
  };
  for (const { moduleRequest, start, end } of record.staticImports)
    add(moduleRequest, TYPE_IMPORT.test(source.slice(start, end)));
  for (const { entries, start, end } of record.staticExports)
    for (const { moduleRequest } of entries)
      if (moduleRequest) add(moduleRequest, TYPE_EXPORT.test(source.slice(start, end)));
  return [...found.values()].sort((left, right) => left.start - right.start);
}

/**
 * Literal module edges, including type-only imports, without interpreting comments or strings.
 *
 * Most files have only plain imports and exports, and the parser has already listed those: the whole
 * tree is built only for a file whose text can hold an edge the list leaves out.
 */
export function moduleSpecifiers(file: string, source: string): SourceSpecifier[] {
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0)
    throw new AggregateError(parsed.errors, `Module syntax is invalid: ${file}`);
  if (!EDGE_OUTSIDE_MODULE_RECORD.test(source))
    return recordedSpecifiers(parsed.module, source);
  const found: SourceSpecifier[] = [];
  collectSpecifiers(parsed.program, found);
  return found;
}
