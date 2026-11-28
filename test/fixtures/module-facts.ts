import path from 'node:path';
import {
  type AstNode,
  child,
  children,
  identifierName,
  isNode,
  parseSource,
  stringField,
  stringValue,
  walk,
} from './source-syntax.ts';

/*
 * What a guard needs to know of a module, read from its syntax tree: which modules it names and
 * which of their names it takes, which names it exports, and which names it still uses itself.
 * A specifier in a comment or in a message string is neither an import nor an export, so none of
 * it is read from text.
 */

/** One module a file names, and the names it takes from it. */
export interface RawImport {
  specifier: string;
  /** The names taken from the module; `all` when the whole module is taken (`*`, `import()`). */
  names: readonly string[] | 'all';
  /** `import type` / `export type`: erased before the code runs, still a use of the module. */
  typeOnly: boolean;
  /** `export … from`: the module is passed on, not used. */
  reexport: boolean;
}

/** A name a file exports. */
export interface RawExport {
  name: string;
  /** The binding in the module itself; differs from `name` for `export { local as name }`. */
  local: string;
  /** `declaration`: written at the export; `list`: `export { local as name }` of a local binding. */
  kind: 'declaration' | 'list';
  /** Where the declaration begins, as a character offset. */
  at: number;
}

export interface ModuleFacts {
  imports: RawImport[];
  exports: RawExport[];
  /** Every string literal of the code, for a resource name that is a file of the package. */
  strings: string[];
}

function bindingNames(pattern: AstNode | null): string[] {
  if (pattern === null) return [];
  if (pattern.type === 'Identifier') return [stringField(pattern, 'name') ?? ''];
  if (pattern.type === 'ObjectPattern')
    return children(pattern, 'properties').flatMap((property) =>
      bindingNames(
        property.type === 'RestElement'
          ? child(property, 'argument')
          : child(property, 'value'),
      ),
    );
  if (pattern.type === 'ArrayPattern')
    return (Array.isArray(pattern.elements) ? pattern.elements : [])
      .filter(isNode)
      .flatMap((element) => bindingNames(element));
  if (pattern.type === 'AssignmentPattern') return bindingNames(child(pattern, 'left'));
  if (pattern.type === 'RestElement') return bindingNames(child(pattern, 'argument'));
  return [];
}

const DECLARATIONS_WITH_ID = new Set([
  'FunctionDeclaration',
  'TSDeclareFunction',
  'ClassDeclaration',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSEnumDeclaration',
  'TSModuleDeclaration',
]);

/** The names an export declaration declares. */
function declaredNames(declaration: AstNode): string[] {
  if (declaration.type === 'VariableDeclaration')
    return children(declaration, 'declarations').flatMap((entry) =>
      bindingNames(child(entry, 'id')),
    );
  if (DECLARATIONS_WITH_ID.has(declaration.type)) {
    const id = child(declaration, 'id');
    return id === null ? [] : [identifierName(id) ?? stringValue(id) ?? ''];
  }
  return [];
}

function moduleName(node: AstNode | null): string | null {
  if (node === null) return null;
  return identifierName(node) ?? stringValue(node);
}

function specifierOf(node: AstNode): string | null {
  return stringValue(child(node, 'source'));
}

function importNames(node: AstNode): readonly string[] | 'all' {
  const names: string[] = [];
  for (const specifier of children(node, 'specifiers')) {
    if (specifier.type === 'ImportNamespaceSpecifier') return 'all';
    if (specifier.type === 'ImportDefaultSpecifier') names.push('default');
    else names.push(moduleName(child(specifier, 'imported')) ?? '');
  }
  return names;
}

function exportFromNames(node: AstNode): readonly string[] {
  return children(node, 'specifiers').map(
    (specifier) => moduleName(child(specifier, 'local')) ?? '',
  );
}

function importsOf(node: AstNode): RawImport[] {
  const typeOnly =
    stringField(node, 'importKind') === 'type' ||
    stringField(node, 'exportKind') === 'type';
  const specifier = specifierOf(node);
  if (node.type === 'ImportDeclaration' && specifier !== null)
    return [{ specifier, names: importNames(node), typeOnly, reexport: false }];
  if (node.type === 'ExportNamedDeclaration' && specifier !== null)
    return [{ specifier, names: exportFromNames(node), typeOnly, reexport: true }];
  if (node.type === 'ExportAllDeclaration' && specifier !== null)
    return [{ specifier, names: 'all', typeOnly, reexport: true }];
  if (node.type === 'ImportExpression') {
    const dynamic = stringValue(child(node, 'source'));
    return dynamic === null
      ? []
      : [{ specifier: dynamic, names: 'all', typeOnly: false, reexport: false }];
  }
  if (node.type === 'TSImportType') {
    const argument = child(node, 'argument');
    const inner = stringValue(
      argument === null ? null : (child(argument, 'literal') ?? argument),
    );
    return inner === null
      ? []
      : [{ specifier: inner, names: 'all', typeOnly: true, reexport: false }];
  }
  if (node.type === 'TSExternalModuleReference') {
    const required = stringValue(child(node, 'expression'));
    return required === null
      ? []
      : [{ specifier: required, names: 'all', typeOnly: false, reexport: false }];
  }
  if (
    node.type === 'CallExpression' &&
    identifierName(child(node, 'callee')) === 'require'
  ) {
    const required = stringValue(children(node, 'arguments')[0] ?? null);
    return required === null
      ? []
      : [{ specifier: required, names: 'all', typeOnly: false, reexport: false }];
  }
  return [];
}

function exportsOf(node: AstNode): RawExport[] {
  if (node.type === 'ExportDefaultDeclaration')
    return [{ name: 'default', local: 'default', kind: 'declaration', at: node.start }];
  if (node.type !== 'ExportNamedDeclaration' || specifierOf(node) !== null) return [];
  const declaration = child(node, 'declaration');
  if (declaration !== null)
    return declaredNames(declaration).map(
      (name): RawExport => ({ name, local: name, kind: 'declaration', at: node.start }),
    );
  return children(node, 'specifiers').map(
    (specifier): RawExport => ({
      name: moduleName(child(specifier, 'exported')) ?? '',
      local: moduleName(child(specifier, 'local')) ?? '',
      kind: 'list',
      at: node.start,
    }),
  );
}

const MODULE_SOURCE_HOLDERS = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'ImportExpression',
  'TSImportType',
  'TSExternalModuleReference',
  'TSLiteralType',
  'ImportSpecifier',
  'ExportSpecifier',
]);

/** Every import, export and file-named string of a module, read from its syntax tree. */
export function moduleFacts(file: string, text: string): ModuleFacts {
  const facts: ModuleFacts = { imports: [], exports: [], strings: [] };
  walk(parseSource(file, text), (node, ancestors) => {
    facts.imports.push(...importsOf(node));
    facts.exports.push(...exportsOf(node));
    const value = node.type === 'Literal' ? stringValue(node) : null;
    const parent = ancestors.at(-1)?.type ?? '';
    if (
      !MODULE_SOURCE_HOLDERS.has(parent) &&
      value !== null &&
      /\.(?:ts|js)$/u.test(value)
    )
      facts.strings.push(value);
  });
  return facts;
}

/**
 * The repository path a specifier written in `from` names: a relative file as it is on disk (a
 * `.js` for an emitted file is its `.ts`), or a subpath of the package when `exportsMap` maps it.
 * Null for anything else, such as a dependency.
 */
export function resolveSpecifier(
  from: string,
  specifier: string,
  exportsMap: ReadonlyMap<string, string>,
): string | null {
  if (specifier.startsWith('.'))
    return path.posix
      .normalize(path.posix.join(path.posix.dirname(from), specifier))
      .replace(/\.js$/u, '.ts');
  if (specifier === 'stitchdevkit') return exportsMap.get('.') ?? null;
  if (specifier.startsWith('stitchdevkit/'))
    return exportsMap.get(`./${specifier.slice('stitchdevkit/'.length)}`) ?? null;
  return null;
}

/**
 * How many times a module still uses `name` itself: identifiers that are neither the name at its
 * declaration or export, nor a property key or a member that happens to be spelled the same.
 */
export function localUses(program: AstNode, name: string): number {
  let uses = 0;
  walk(program, (node, ancestors) => {
    if (node.type !== 'Identifier' || stringField(node, 'name') !== name) return;
    const parent = ancestors.at(-1);
    if (parent === undefined) return;
    if (parent.type === 'ExportSpecifier') return;
    if (DECLARATIONS_WITH_ID.has(parent.type) && child(parent, 'id') === node) return;
    if (parent.type === 'VariableDeclarator' && child(parent, 'id') === node) return;
    if (parent.type === 'MemberExpression' && child(parent, 'property') === node)
      if (parent.computed !== true) return;
    if (parent.type === 'Property' || parent.type === 'PropertyDefinition')
      if (
        child(parent, 'key') === node &&
        parent.computed !== true &&
        parent.shorthand !== true
      )
        return;
    if (
      parent.type === 'TSPropertySignature' ||
      parent.type === 'MethodDefinition' ||
      parent.type === 'TSMethodSignature'
    )
      if (child(parent, 'key') === node && parent.computed !== true) return;
    uses += 1;
  });
  return uses;
}
