import { readFileSync } from 'node:fs';
import { parseSync } from 'oxc-parser';
import {
  identifierName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';

const GENERATED_NAMED_IMPORT = /\bimport\s*(?:type\s+)?\{([^}]*)\}\s*from\b/g;
const TYPE_DECLARATIONS = new Set([
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSEnumDeclaration',
]);

/** One name a module exports: declared in it, or passed on from the module `from` names. */
export type ModuleExport =
  | { kind: 'local'; node: SemanticNode; statementStart: number; local: string }
  | {
      kind: 'forward';
      node: SemanticNode;
      statementStart: number;
      from: string;
      imported: string;
    };

/** A module as the workspace rules read it: what it exports, takes and declares. */
export interface WorkspaceModule {
  readonly file: string;
  readonly source: string;
  readonly comments: readonly SourceComment[];
  readonly exports: Map<string, ModuleExport>;
  /** `export * from '…'`: names the module passes on without naming them. */
  readonly stars: string[];
  /** What the module takes from others: a list of names, or every export (`*`). */
  readonly uses: Array<{ from: string; names: readonly string[] | '*' }>;
  /**
   * Names imported where the scan cannot see from which module: code a test writes into a string
   * and runs as another program, `const { a } = await import(path)` with a computed path.
   */
  readonly unplacedNames: string[];
  /**
   * The names each top-level declaration mentions where a type is written (`: T`, `typeof x`,
   * `extends`, `implements`), keyed by the name it declares: a module that infers the type of
   * that declaration has to name them.
   */
  readonly typeReferences: Map<string, Set<string>>;
  /** Top-level `interface`, `type` and `enum` declarations, exported or not. */
  readonly typeDeclarations: Array<{ name: string; node: SemanticNode }>;
}

function stringValue(node: unknown): string | null {
  return semanticNode(node) && typeof node.value === 'string' ? node.value : null;
}

function exportedName(node: unknown): string | undefined {
  return identifierName(node) ?? stringValue(node) ?? undefined;
}

function bindingNames(pattern: unknown, into: SemanticNode[]): void {
  if (!semanticNode(pattern)) return;
  if (pattern.type === 'Identifier') into.push(pattern);
  else if (pattern.type === 'ObjectPattern' && Array.isArray(pattern.properties))
    for (const property of pattern.properties) {
      if (!semanticNode(property)) continue;
      bindingNames(
        property.type === 'RestElement' ? property.argument : property.value,
        into,
      );
    }
  else if (pattern.type === 'ArrayPattern' && Array.isArray(pattern.elements))
    for (const element of pattern.elements) bindingNames(element, into);
  else if (pattern.type === 'AssignmentPattern') bindingNames(pattern.left, into);
  else if (pattern.type === 'RestElement') bindingNames(pattern.argument, into);
}

/** The names a declaration after `export` introduces, each with the node that names it. */
function declaredNames(declaration: SemanticNode): SemanticNode[] {
  if (
    declaration.type === 'VariableDeclaration' &&
    Array.isArray(declaration.declarations)
  ) {
    const names: SemanticNode[] = [];
    for (const declarator of declaration.declarations)
      if (semanticNode(declarator)) bindingNames(declarator.id, names);
    return names;
  }
  return semanticNode(declaration.id) && declaration.id.type === 'Identifier'
    ? [declaration.id]
    : [];
}

function leftmostName(node: unknown): string | undefined {
  if (!semanticNode(node)) return undefined;
  if (node.type === 'TSQualifiedName' || node.type === 'MemberExpression')
    return leftmostName(node.type === 'TSQualifiedName' ? node.left : node.object);
  return identifierName(node);
}

/** The names a declaration writes in type positions, and the class it extends. */
function typeNamesIn(node: SemanticNode, into: Set<string>): void {
  const named =
    node.type === 'TSTypeReference'
      ? node.typeName
      : node.type === 'TSTypeQuery'
        ? node.exprName
        : node.type === 'TSInterfaceHeritage' || node.type === 'TSClassImplements'
          ? node.expression
          : node.type === 'ClassDeclaration' || node.type === 'ClassExpression'
            ? node.superClass
            : undefined;
  const name = leftmostName(named);
  if (name) into.add(name);
  for (const child of semanticChildren(node)) typeNamesIn(child, into);
}

/** The names `import { a, b as c } from …` takes, written in a string the module builds. */
function namesInGeneratedCode(text: string, into: string[]): void {
  for (const match of text.matchAll(GENERATED_NAMED_IMPORT))
    for (const part of (match[1] ?? '').split(',')) {
      const name = part
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) into.push(name);
    }
}

function importExpressionOf(node: unknown): SemanticNode | null {
  if (!semanticNode(node)) return null;
  if (node.type === 'AwaitExpression') return importExpressionOf(node.argument);
  return node.type === 'ImportExpression' ? node : null;
}

/** `const { a, b } = await import('…')`: the names taken, keyed by the import expression. */
function destructuredImports(
  node: SemanticNode,
  into: Map<SemanticNode, string[]>,
): void {
  if (
    node.type === 'VariableDeclarator' &&
    semanticNode(node.id) &&
    node.id.type === 'ObjectPattern' &&
    Array.isArray(node.id.properties)
  ) {
    const expression = importExpressionOf(node.init);
    const names = node.id.properties.flatMap((property) =>
      semanticNode(property) &&
      property.type !== 'RestElement' &&
      property.computed !== true
        ? [exportedName(property.key)].filter(
            (name): name is string => name !== undefined,
          )
        : [],
    );
    if (expression && names.length === node.id.properties.length)
      into.set(expression, names);
  }
  for (const child of semanticChildren(node)) destructuredImports(child, into);
}

function cookedText(node: SemanticNode): string | null {
  const value = node.value;
  return typeof value === 'object' &&
    value !== null &&
    'cooked' in value &&
    typeof value.cooked === 'string'
    ? value.cooked
    : null;
}

/** The specifier `require('…')`, `import('…').T` and `import x = require('…')` name. */
function wholeModuleSpecifier(node: SemanticNode): string | null {
  if (
    node.type === 'CallExpression' &&
    identifierName(node.callee) === 'require' &&
    Array.isArray(node.arguments)
  )
    return stringValue(node.arguments[0]);
  if (node.type === 'TSImportType') {
    const argument = semanticNode(node.argument) ? node.argument : null;
    return (
      stringValue(argument?.type === 'TSLiteralType' ? argument.literal : argument) ??
      stringValue(node.source)
    );
  }
  if (node.type === 'TSExternalModuleReference') return stringValue(node.expression);
  return null;
}

/**
 * Every dynamic use: `import('…')` (the whole module, or the names a destructuring takes),
 * `require`, `import('…').T`, and names imported by code written into a string.
 */
function dynamicUses(
  node: SemanticNode,
  destructured: ReadonlyMap<SemanticNode, string[]>,
  module: WorkspaceModule,
): void {
  if (node.type === 'ImportExpression') {
    const specifier = stringValue(node.source);
    const names = destructured.get(node);
    if (specifier) module.uses.push({ from: specifier, names: names ?? '*' });
    else if (names) module.unplacedNames.push(...names);
  } else if (node.type === 'TemplateElement') {
    const text = cookedText(node);
    if (text) namesInGeneratedCode(text, module.unplacedNames);
  } else if (node.type === 'Literal' && typeof node.value === 'string') {
    namesInGeneratedCode(node.value, module.unplacedNames);
  } else {
    const specifier = wholeModuleSpecifier(node);
    if (specifier) module.uses.push({ from: specifier, names: '*' });
  }
  for (const child of semanticChildren(node)) dynamicUses(child, destructured, module);
}

function importUse(
  statement: SemanticNode,
  from: string,
): WorkspaceModule['uses'][number] {
  const specifiers = Array.isArray(statement.specifiers) ? statement.specifiers : [];
  if (
    specifiers.some(
      (item) => semanticNode(item) && item.type === 'ImportNamespaceSpecifier',
    )
  )
    return { from, names: '*' };
  return {
    from,
    names: specifiers.flatMap((item) => {
      if (!semanticNode(item)) return [];
      if (item.type === 'ImportDefaultSpecifier') return ['default'];
      const name = exportedName(item.imported);
      return name ? [name] : [];
    }),
  };
}

function readExportNamed(statement: SemanticNode, module: WorkspaceModule): void {
  const statementStart = statement.start ?? 0;
  const from = stringValue(statement.source);
  if (semanticNode(statement.declaration))
    for (const id of declaredNames(statement.declaration)) {
      const name = identifierName(id);
      if (name && !module.exports.has(name))
        module.exports.set(name, {
          kind: 'local',
          node: id,
          statementStart,
          local: name,
        });
    }
  for (const specifier of Array.isArray(statement.specifiers)
    ? statement.specifiers
    : []) {
    if (!semanticNode(specifier)) continue;
    const name = exportedName(specifier.exported);
    const local = exportedName(specifier.local);
    if (!name || !local || module.exports.has(name)) continue;
    module.exports.set(
      name,
      from === null
        ? { kind: 'local', node: specifier, statementStart, local }
        : { kind: 'forward', node: specifier, statementStart, from, imported: local },
    );
  }
}

function readStatement(statement: SemanticNode, module: WorkspaceModule): void {
  const declaration =
    statement.type === 'ExportNamedDeclaration' && semanticNode(statement.declaration)
      ? statement.declaration
      : statement;
  const typeName = TYPE_DECLARATIONS.has(declaration.type)
    ? identifierName(declaration.id)
    : undefined;
  if (typeName) module.typeDeclarations.push({ name: typeName, node: declaration });
  if (!statement.type.startsWith('Import') && statement.type !== 'ExportAllDeclaration') {
    const mentioned = new Set<string>();
    typeNamesIn(declaration, mentioned);
    for (const id of declaredNames(declaration)) {
      const name = identifierName(id);
      if (name) module.typeReferences.set(name, mentioned);
    }
  }
  if (statement.type === 'ImportDeclaration') {
    const from = stringValue(statement.source);
    if (from !== null) module.uses.push(importUse(statement, from));
  } else if (statement.type === 'ExportAllDeclaration') {
    const from = stringValue(statement.source);
    if (from === null) return;
    const name = exportedName(statement.exported);
    if (name === undefined) module.stars.push(from);
    else
      module.exports.set(name, {
        kind: 'forward',
        node: statement,
        statementStart: statement.start ?? 0,
        from,
        imported: '*',
      });
  } else if (statement.type === 'ExportNamedDeclaration')
    readExportNamed(statement, module);
}

export function readModule(file: string): WorkspaceModule | null {
  const source = readFileSync(file, 'utf8');
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0 || !semanticNode(parsed.program)) return null;
  const module: WorkspaceModule = {
    file,
    source,
    comments: parsed.comments,
    exports: new Map(),
    stars: [],
    uses: [],
    unplacedNames: [],
    typeReferences: new Map(),
    typeDeclarations: [],
  };
  for (const statement of Array.isArray(parsed.program.body) ? parsed.program.body : [])
    if (semanticNode(statement)) readStatement(statement, module);
  const destructured = new Map<SemanticNode, string[]>();
  destructuredImports(parsed.program, destructured);
  dynamicUses(parsed.program, destructured, module);
  return module;
}
