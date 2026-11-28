import { readFileSync } from 'node:fs';
import { parseSync } from 'oxc-parser';

interface AstNode {
  type: string;
  start?: number;
  [key: string]: unknown;
}

export interface SourceImport {
  module: string;
  line: number;
  imported: string[];
}

interface FrontendQuerySource {
  imports: SourceImport[];
  inlineKeys: number[];
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function literal(node: unknown): string | null {
  if (!isNode(node)) return null;
  const value = Reflect.get(node, 'value');
  return (node.type === 'Literal' || node.type === 'StringLiteral') &&
    typeof value === 'string'
    ? value
    : null;
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index++) {
    if (source[index] === '\n') line += 1;
  }
  return line;
}

function importedName(specifier: AstNode): string | null {
  if (specifier.type === 'ImportDefaultSpecifier') return 'default';
  if (specifier.type === 'ImportNamespaceSpecifier') return '*';
  if (specifier.type !== 'ImportSpecifier') return null;
  const imported = isNode(specifier.imported) ? specifier.imported : null;
  const name = imported && Reflect.get(imported, 'name');
  if (typeof name === 'string') return name;
  const value = imported && Reflect.get(imported, 'value');
  return typeof value === 'string' ? value : null;
}

function propertyName(node: AstNode): string | null {
  const key = isNode(node.key) ? node.key : null;
  if (!key) return null;
  const name = Reflect.get(key, 'name');
  if (typeof name === 'string') return name;
  const value = Reflect.get(key, 'value');
  return typeof value === 'string' ? value : null;
}

function collect(node: unknown, source: string, result: FrontendQuerySource): void {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, source, result);
    return;
  }
  if (!isNode(node)) return;

  if (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportNamedDeclaration' ||
    node.type === 'ExportAllDeclaration' ||
    node.type === 'ImportExpression'
  ) {
    const module = literal(node.source);
    if (module) {
      const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
      result.imports.push({
        module,
        line: lineOf(source, node.start ?? 0),
        imported: specifiers
          .filter(isNode)
          .map(importedName)
          .filter((name): name is string => name !== null),
      });
    }
  } else if (node.type === 'CallExpression') {
    const callee = isNode(node.callee) ? node.callee : null;
    if (callee?.type === 'Identifier' && callee.name === 'require') {
      const argument = Array.isArray(node.arguments) ? node.arguments[0] : null;
      const module = literal(argument);
      if (module) {
        result.imports.push({
          module,
          line: lineOf(source, node.start ?? 0),
          imported: ['*'],
        });
      }
    }
  }

  if (
    (node.type === 'Property' || node.type === 'ObjectProperty') &&
    ['queryKey', 'mutationKey'].includes(propertyName(node) ?? '')
  ) {
    result.inlineKeys.push(lineOf(source, node.start ?? 0));
  }

  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    collect(node[key], source, result);
  }
}

export function inspectFrontendQuerySource(file: string): FrontendQuerySource {
  const source = readFileSync(file, 'utf8');
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    throw new Error(`Cannot inspect frontend query boundary in ${file}`);
  }
  const result: FrontendQuerySource = { imports: [], inlineKeys: [] };
  collect(parsed.program, source, result);
  return result;
}
