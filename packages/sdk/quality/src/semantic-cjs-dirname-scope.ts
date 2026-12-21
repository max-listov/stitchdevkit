import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isMissing } from '../../src/fs-presence.ts';
import { identifierName, type SemanticNode, semanticNode } from './semantic-ast.ts';
import {
  TEST_DIRECTORY,
  TEST_FILE,
  TEST_SUPPORT_FILE,
} from './semantic-test-weakening.ts';

const PUBLIC_DIRECTORY = /(?:^|\/)public\//;

export const FUNCTION_NODE_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

export type PackageModuleType = 'module' | 'commonjs' | 'unspecified' | 'none';

function readPackageModuleType(
  file: string,
  cache: Map<string, PackageModuleType>,
): PackageModuleType {
  const visited: string[] = [];
  let dir = path.dirname(path.resolve(file));
  while (true) {
    const cached = cache.get(dir);
    if (cached !== undefined) {
      for (const d of visited) cache.set(d, cached);
      return cached;
    }
    visited.push(dir);
    const manifestPath = path.join(dir, 'package.json');
    try {
      const raw = readFileSync(manifestPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const rawType =
        typeof parsed === 'object' && parsed !== null
          ? Reflect.get(parsed, 'type')
          : undefined;
      const result: PackageModuleType =
        rawType === 'module'
          ? 'module'
          : rawType === 'commonjs'
            ? 'commonjs'
            : 'unspecified';
      for (const d of visited) cache.set(d, result);
      return result;
    } catch (error) {
      if (!isMissing(error)) {
        for (const d of visited) cache.set(d, 'unspecified');
        return 'unspecified';
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      for (const d of visited) cache.set(d, 'none');
      return 'none';
    }
    dir = parent;
  }
}

function hasTopLevelEsmSyntax(program: SemanticNode): boolean {
  if (!Array.isArray(program.body)) return false;
  for (const statement of program.body) {
    if (!semanticNode(statement)) continue;
    if (
      statement.type === 'ImportDeclaration' ||
      statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration' ||
      statement.type === 'ExportAllDeclaration'
    ) {
      return true;
    }
  }
  return false;
}

export function isEsmSubjectFile(input: {
  file: string;
  root?: string;
  program: SemanticNode;
  packageTypeCache: Map<string, PackageModuleType>;
}): boolean {
  const normalized = input.file.replaceAll('\\', '/');
  if (/\.d\.[cm]?ts$/u.test(normalized) || /\.c[jt]s$/u.test(normalized)) return false;
  const rel =
    input.root !== undefined
      ? path.relative(input.root, input.file).replaceAll('\\', '/')
      : normalized;
  if (TEST_FILE.test(rel) || TEST_SUPPORT_FILE.test(rel) || TEST_DIRECTORY.test(rel)) {
    return false;
  }
  if (/\.m[jt]s$/u.test(normalized)) return true;

  const packageType = readPackageModuleType(input.file, input.packageTypeCache);
  if (/\.jsx?$/u.test(normalized)) {
    if (packageType !== 'module') return false;
    if (PUBLIC_DIRECTORY.test(rel) && !hasTopLevelEsmSyntax(input.program)) return false;
    return true;
  }
  if (/\.tsx?$/u.test(normalized)) {
    return packageType !== 'commonjs';
  }
  return false;
}

export function collectPatternBindings(pattern: unknown, target: Set<string>): void {
  if (!semanticNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier': {
      const name = identifierName(pattern);
      if (name !== undefined) target.add(name);
      return;
    }
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, target);
      return;
    case 'RestElement':
      collectPatternBindings(pattern.argument, target);
      return;
    case 'ArrayPattern':
      if (Array.isArray(pattern.elements)) {
        for (const element of pattern.elements) collectPatternBindings(element, target);
      }
      return;
    case 'ObjectPattern':
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (semanticNode(prop) && prop.type === 'Property') {
            collectPatternBindings(prop.value, target);
          } else {
            collectPatternBindings(prop, target);
          }
        }
      }
      return;
    case 'TSParameterProperty':
      collectPatternBindings(pattern.parameter, target);
      return;
    default:
      return;
  }
}

/**
 * Collect runtime `var`-hoisted names inside a function/program/namespace body without crossing
 * nested function, class static block, or nested namespace boundaries, and ignoring ambient
 * `declare` declarations.
 */
export function collectHoistedVars(node: unknown, target: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectHoistedVars(item, target);
    return;
  }
  if (!semanticNode(node)) return;
  if (
    FUNCTION_NODE_TYPES.has(node.type) ||
    node.type === 'StaticBlock' ||
    node.type === 'TSModuleDeclaration' ||
    node.declare === true
  ) {
    return;
  }
  if (
    node.type === 'VariableDeclaration' &&
    node.kind === 'var' &&
    Array.isArray(node.declarations)
  ) {
    for (const decl of node.declarations) {
      if (semanticNode(decl)) collectPatternBindings(decl.id, target);
    }
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    if (key.startsWith('type')) continue;
    collectHoistedVars(child, target);
  }
}

/**
 * Collect runtime lexical declarations directly owned by a statement list (Program,
 * BlockStatement, SwitchCase, TSModuleBlock), excluding ambient `declare` and type-only imports.
 */
export function collectDirectLexicalBindings(
  statements: readonly unknown[],
  target: Set<string>,
): void {
  for (const raw of statements) {
    if (!semanticNode(raw)) continue;
    if (raw.declare === true) continue;
    const stmt =
      raw.type === 'ExportNamedDeclaration' &&
      raw.exportKind !== 'type' &&
      semanticNode(raw.declaration)
        ? raw.declaration
        : raw.type === 'ExportDefaultDeclaration' && semanticNode(raw.declaration)
          ? raw.declaration
          : raw;
    if (stmt.declare === true) continue;
    if (stmt.type === 'ImportDeclaration') {
      if (stmt.importKind === 'type' || !Array.isArray(stmt.specifiers)) continue;
      for (const spec of stmt.specifiers) {
        if (!semanticNode(spec) || spec.importKind === 'type') continue;
        const local = identifierName(spec.local);
        if (local !== undefined) target.add(local);
      }
    } else if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations)) {
      for (const decl of stmt.declarations) {
        if (semanticNode(decl)) collectPatternBindings(decl.id, target);
      }
    } else if (
      stmt.type === 'FunctionDeclaration' ||
      stmt.type === 'ClassDeclaration' ||
      stmt.type === 'TSEnumDeclaration'
    ) {
      const name = identifierName(stmt.id);
      if (name !== undefined) target.add(name);
    }
  }
}
