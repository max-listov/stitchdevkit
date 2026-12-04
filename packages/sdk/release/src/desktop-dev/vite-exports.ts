import { parseSync } from 'oxc-parser';
import { moduleSpecifiers } from '../../../src/module-specifiers.ts';
import type { ModuleFailure } from './vite-graph.ts';

export interface RuntimeExportSummary {
  readonly names: ReadonlySet<string>;
  readonly starReExports: number;
}

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof Reflect.get(value, 'type') === 'string'
  );
}

function astArray(value: unknown): AstNode[] {
  if (!Array.isArray(value)) return [];
  const items: AstNode[] = [];
  for (const entry of value) {
    if (isAstNode(entry)) items.push(entry);
  }
  return items;
}

function stringLiteralValue(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  if (node.type !== 'Literal' && node.type !== 'StringLiteral') return null;
  const value = Reflect.get(node, 'value');
  return typeof value === 'string' ? value : null;
}

function exportIdentifierName(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  if (node.type === 'Identifier') {
    const name = Reflect.get(node, 'name');
    return typeof name === 'string' ? name : null;
  }
  return stringLiteralValue(node);
}

function collectPatternBindings(pattern: unknown, names: Set<string>): void {
  if (!isAstNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier': {
      const name = Reflect.get(pattern, 'name');
      if (typeof name === 'string') names.add(name);
      return;
    }
    case 'AssignmentPattern': {
      collectPatternBindings(Reflect.get(pattern, 'left'), names);
      return;
    }
    case 'RestElement': {
      collectPatternBindings(Reflect.get(pattern, 'argument'), names);
      return;
    }
    case 'ObjectPattern': {
      for (const property of astArray(Reflect.get(pattern, 'properties'))) {
        if (property.type === 'RestElement') {
          collectPatternBindings(Reflect.get(property, 'argument'), names);
        } else if (property.type === 'Property') {
          collectPatternBindings(Reflect.get(property, 'value'), names);
        }
      }
      return;
    }
    case 'ArrayPattern': {
      const elements = Reflect.get(pattern, 'elements');
      if (!Array.isArray(elements)) return;
      for (const element of elements) {
        if (element !== null) collectPatternBindings(element, names);
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Extract static runtime import and re-export specifiers from a JS/TS module via `moduleSpecifiers`.
 * Throws when the served script does not parse.
 */
export function extractStaticImports(fileName: string, code: string): string[] {
  return moduleSpecifiers(fileName, code)
    .filter((spec) => !spec.typeOnly && !spec.dynamic)
    .map((spec) => spec.value);
}

function collectLocalBindingKinds(body: readonly AstNode[]): {
  readonly typeOnly: ReadonlySet<string>;
  readonly runtime: ReadonlySet<string>;
} {
  const typeOnly = new Set<string>();
  const runtime = new Set<string>();

  const recordDeclaration = (declaration: AstNode): void => {
    const isDeclare = Reflect.get(declaration, 'declare') === true;
    if (
      declaration.type === 'TSInterfaceDeclaration' ||
      declaration.type === 'TSTypeAliasDeclaration' ||
      declaration.type === 'TSDeclareFunction'
    ) {
      const name = exportIdentifierName(Reflect.get(declaration, 'id'));
      if (name !== null) typeOnly.add(name);
      return;
    }
    if (declaration.type === 'TSEnumDeclaration') {
      const name = exportIdentifierName(Reflect.get(declaration, 'id'));
      if (name === null) return;
      if (isDeclare || Reflect.get(declaration, 'const') === true) typeOnly.add(name);
      else runtime.add(name);
      return;
    }
    if (declaration.type === 'VariableDeclaration') {
      const target = isDeclare ? typeOnly : runtime;
      for (const declarator of astArray(Reflect.get(declaration, 'declarations'))) {
        collectPatternBindings(Reflect.get(declarator, 'id'), target);
      }
      return;
    }
    if (
      declaration.type === 'FunctionDeclaration' ||
      declaration.type === 'ClassDeclaration'
    ) {
      const name = exportIdentifierName(Reflect.get(declaration, 'id'));
      if (name !== null) (isDeclare ? typeOnly : runtime).add(name);
    }
  };

  for (const statement of body) {
    if (statement.type === 'ImportDeclaration') {
      const stmtTypeOnly = Reflect.get(statement, 'importKind') === 'type';
      for (const specifier of astArray(Reflect.get(statement, 'specifiers'))) {
        const localName = exportIdentifierName(Reflect.get(specifier, 'local'));
        if (localName === null) continue;
        const specTypeOnly =
          stmtTypeOnly || Reflect.get(specifier, 'importKind') === 'type';
        if (specTypeOnly) typeOnly.add(localName);
        else runtime.add(localName);
      }
      continue;
    }
    recordDeclaration(statement);
  }
  return { typeOnly, runtime };
}

/**
 * Extract runtime export names and the count of value `export * from` directives from `code`.
 * Excludes TypeScript type-only exports (`export type`, `interface`, `declare`, `export { type X }`,
 * `export { LocalInterface }`, `export type *`, `const enum`). Returns `null` when `code` does not
 * parse (for example while a file is mid-edit on disk).
 */
export function extractRuntimeExports(
  fileName: string,
  code: string,
): RuntimeExportSummary | null {
  const parsed = parseSync(fileName, code);
  if (parsed.errors.length > 0) return null;
  const body = astArray(Reflect.get(parsed.program, 'body'));
  const localBindings = collectLocalBindingKinds(body);
  const names = new Set<string>();
  let starReExports = 0;

  for (const statement of body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      const declaration = Reflect.get(statement, 'declaration');
      if (
        isAstNode(declaration) &&
        (declaration.type === 'TSInterfaceDeclaration' ||
          declaration.type === 'TSTypeAliasDeclaration' ||
          declaration.type === 'TSDeclareFunction' ||
          Reflect.get(declaration, 'declare') === true)
      ) {
        continue;
      }
      names.add('default');
      continue;
    }

    if (statement.type === 'ExportAllDeclaration') {
      if (Reflect.get(statement, 'exportKind') === 'type') continue;
      const exported = exportIdentifierName(Reflect.get(statement, 'exported'));
      if (exported !== null) names.add(exported);
      else starReExports += 1;
      continue;
    }

    if (statement.type === 'ExportNamedDeclaration') {
      if (Reflect.get(statement, 'exportKind') === 'type') continue;
      const hasSource = Reflect.get(statement, 'source') !== null;
      const declaration = Reflect.get(statement, 'declaration');
      if (isAstNode(declaration) && Reflect.get(declaration, 'declare') !== true) {
        if (declaration.type === 'VariableDeclaration') {
          for (const declarator of astArray(Reflect.get(declaration, 'declarations'))) {
            collectPatternBindings(Reflect.get(declarator, 'id'), names);
          }
        } else if (
          declaration.type === 'FunctionDeclaration' ||
          declaration.type === 'ClassDeclaration'
        ) {
          const name = exportIdentifierName(Reflect.get(declaration, 'id'));
          if (name !== null) names.add(name);
        } else if (
          declaration.type === 'TSEnumDeclaration' &&
          Reflect.get(declaration, 'const') !== true
        ) {
          const name = exportIdentifierName(Reflect.get(declaration, 'id'));
          if (name !== null) names.add(name);
        }
      }
      for (const specifier of astArray(Reflect.get(statement, 'specifiers'))) {
        if (Reflect.get(specifier, 'exportKind') === 'type') continue;
        if (!hasSource) {
          const localName = exportIdentifierName(Reflect.get(specifier, 'local'));
          if (
            localName !== null &&
            localBindings.typeOnly.has(localName) &&
            !localBindings.runtime.has(localName)
          ) {
            continue;
          }
        }
        const exported = exportIdentifierName(Reflect.get(specifier, 'exported'));
        if (exported !== null) names.add(exported);
      }
    }
  }

  return { names, starReExports };
}

/**
 * Compare disk runtime exports against Vite's served module exports.
 * Returns a `stale-module` failure when disk declares runtime bindings or `export *` re-exports
 * that Vite is not serving, or `null` when consistent or unparseable on disk.
 */
export function detectStaleModuleExports(
  urlPath: string,
  diskFile: string,
  diskSource: string,
  servedBody: string,
): { readonly failure: ModuleFailure | null; readonly verified: boolean } {
  const diskExports = extractRuntimeExports(diskFile, diskSource);
  if (diskExports === null) return { failure: null, verified: false };
  const servedExports = extractRuntimeExports('served.js', servedBody);
  if (servedExports === null) return { failure: null, verified: false };
  const missingNames = [...diskExports.names]
    .filter((name) => !servedExports.names.has(name))
    .sort();
  const starMismatch = diskExports.starReExports !== servedExports.starReExports;
  if (missingNames.length === 0 && !starMismatch) {
    return { failure: null, verified: true };
  }
  const reasons: string[] = [];
  if (missingNames.length > 0) {
    const preview = missingNames.slice(0, 5).join(', ');
    const more = missingNames.length > 5 ? ` (+${missingNames.length - 5} more)` : '';
    reasons.push(`missing export(s) ${preview}${more}`);
  }
  if (starMismatch) {
    reasons.push(
      `export * count disk=${diskExports.starReExports} served=${servedExports.starReExports}`,
    );
  }
  return {
    failure: {
      path: urlPath,
      kind: 'stale-module',
      answer: `200 stale module: ${reasons.join('; ')}`,
    },
    verified: false,
  };
}
