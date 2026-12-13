import {
  identifierName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';

/** A second name the module gives a binding it already holds under another one. */
interface NameAlias {
  node: SemanticNode;
  detail: string;
}

/**
 * The marker that keeps a second name on purpose, with its reason: `// alias: <reason>` on the line
 * above or at the end of the line. One that excuses nothing is itself a finding, so a reason that
 * expired does not stay behind to excuse the next alias written there.
 */
const ALIAS_MARKER = /^[\s*]*alias\s*:\s*\S/;

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'TSDeclareFunction',
]);

/** `const` when every binding of the name in the module is one nothing can assign again. */
type BindingKind = 'const' | 'mutable';

function patternNames(pattern: unknown): string[] {
  if (!semanticNode(pattern)) return [];
  switch (pattern.type) {
    case 'Identifier':
      return typeof pattern.name === 'string' ? [pattern.name] : [];
    case 'AssignmentPattern':
      return patternNames(pattern.left);
    case 'RestElement':
      return patternNames(pattern.argument);
    case 'ArrayPattern':
      return Array.isArray(pattern.elements)
        ? pattern.elements.flatMap(patternNames)
        : [];
    case 'ObjectPattern':
      return Array.isArray(pattern.properties)
        ? pattern.properties.flatMap((property) =>
            semanticNode(property) && property.type === 'Property'
              ? patternNames(property.value)
              : patternNames(property),
          )
        : [];
    case 'TSParameterProperty':
      return patternNames(pattern.parameter);
    default:
      return [];
  }
}

function moduleBindings(program: SemanticNode): Map<string, BindingKind> {
  const bindings = new Map<string, BindingKind>();
  const bind = (name: string, kind: BindingKind) => {
    bindings.set(name, bindings.get(name) === 'mutable' ? 'mutable' : kind);
  };
  const visit = (node: SemanticNode) => {
    if (node.type === 'ImportDeclaration' && Array.isArray(node.specifiers))
      for (const specifier of node.specifiers) {
        const local = semanticNode(specifier)
          ? identifierName(specifier.local)
          : undefined;
        if (local !== undefined) bind(local, 'const');
      }
    if (node.type === 'VariableDeclaration' && Array.isArray(node.declarations))
      for (const declarator of node.declarations)
        if (semanticNode(declarator))
          for (const name of patternNames(declarator.id))
            bind(name, node.kind === 'const' ? 'const' : 'mutable');
    if (
      (node.type === 'FunctionDeclaration' ||
        node.type === 'ClassDeclaration' ||
        node.type === 'TSEnumDeclaration') &&
      identifierName(node.id) !== undefined
    )
      bind(identifierName(node.id) ?? '', 'const');
    if (FUNCTION_TYPES.has(node.type) && Array.isArray(node.params))
      for (const parameter of node.params)
        for (const name of patternNames(parameter)) bind(name, 'mutable');
    if (node.type === 'CatchClause')
      for (const name of patternNames(node.param)) bind(name, 'mutable');
    for (const child of semanticChildren(node)) visit(child);
  };
  visit(program);
  return bindings;
}

function specifierSource(declaration: SemanticNode): string | undefined {
  return semanticNode(declaration.source) && typeof declaration.source.value === 'string'
    ? declaration.source.value
    : undefined;
}

/**
 * A module of this repository, whose names are ours to fix where they are declared. A JSON module
 * is not: its names are the keys of a data file (`version` of a manifest), and renaming one on
 * import is the only way to give it a name that says what it is.
 */
function ownModule(specifier: string | undefined): boolean {
  if (specifier === undefined) return true;
  return specifier.startsWith('.') && !specifier.endsWith('.json');
}

function exportedName(value: unknown): string | undefined {
  if (!semanticNode(value)) return undefined;
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  return identifierName(value);
}

/**
 * `const Contract: ContractShape<Writer, Reader> = ContractDefinition` gives the value the type a
 * declaration file can print and a reader is promised, which its inferred type is not: a boundary
 * between two types, not a second name. So does a type written out in place — a mapped type keyed
 * by method name, an object type, a union, a function type. A plain named type, a keyword or
 * `typeof` the target (`const name: Name = NAME`) promises nothing the binding did not already say,
 * so it is judged as an alias.
 */
function declaresAShape(id: unknown): boolean {
  if (!semanticNode(id) || !semanticNode(id.typeAnnotation)) return false;
  const annotation = id.typeAnnotation.typeAnnotation;
  if (!semanticNode(annotation)) return false;
  if (annotation.type === 'TSTypeReference')
    return semanticNode(annotation.typeArguments);
  return annotation.type !== 'TSTypeQuery' && !annotation.type.endsWith('Keyword');
}

/** The names the module publishes: its exported declarations and the locals of its `export { … }`. */
function moduleExports(program: SemanticNode): Set<string> {
  const names = new Set<string>();
  for (const statement of semanticChildren(program)) {
    if (statement.type !== 'ExportNamedDeclaration') continue;
    if (semanticNode(statement.declaration)) {
      const declaration = statement.declaration;
      const id = identifierName(declaration.id);
      if (id !== undefined) names.add(id);
      if (Array.isArray(declaration.declarations))
        for (const declarator of declaration.declarations)
          if (semanticNode(declarator))
            for (const name of patternNames(declarator.id)) names.add(name);
    }
    if (specifierSource(statement) === undefined && Array.isArray(statement.specifiers))
      for (const specifier of statement.specifiers) {
        const local = semanticNode(specifier) ? exportedName(specifier.local) : undefined;
        if (local !== undefined) names.add(local);
      }
  }
  return names;
}

/** The locals the module imports from a module of this repository, whose names are ours. */
function repositoryImports(program: SemanticNode): Set<string> {
  const names = new Set<string>();
  for (const statement of semanticChildren(program)) {
    if (statement.type !== 'ImportDeclaration' || !ownModule(specifierSource(statement)))
      continue;
    for (const specifier of Array.isArray(statement.specifiers)
      ? statement.specifiers
      : []) {
      const local = semanticNode(specifier) ? identifierName(specifier.local) : undefined;
      if (local !== undefined) names.add(local);
    }
  }
  return names;
}

/**
 * `export const Name = target` (or `const Name = target` with `export { Name }`) is the one name the module publishes for a binding it declares or
 * takes from a package: a framework reads `GET` from a route whose handler is shared, a component
 * library re-exports a primitive under its own name. A reader of the module meets one name, so it
 * is not a second one. A module that publishes the target too publishes one thing twice, and a
 * target imported from this repository already has its name, which is the one to use.
 */
function publishesItsOnlyName(
  name: string,
  target: string,
  module: { published: ReadonlySet<string>; repository: ReadonlySet<string> },
): boolean {
  return (
    module.published.has(name) &&
    !module.published.has(target) &&
    !module.repository.has(target)
  );
}

function candidates(
  program: SemanticNode,
  bindings: Map<string, BindingKind>,
): Array<NameAlias & { statementStart: number }> {
  const found: Array<NameAlias & { statementStart: number }> = [];
  const module = {
    published: moduleExports(program),
    repository: repositoryImports(program),
  };
  const visit = (node: SemanticNode, statementStart: number) => {
    const statement =
      node.type.endsWith('Declaration') || node.type.endsWith('Statement')
        ? (node.start ?? statementStart)
        : statementStart;
    if (node.type === 'VariableDeclaration' && node.kind === 'const')
      for (const declarator of Array.isArray(node.declarations)
        ? node.declarations
        : []) {
        if (!semanticNode(declarator)) continue;
        const name = identifierName(declarator.id);
        const target = identifierName(declarator.init);
        if (
          name !== undefined &&
          target !== undefined &&
          bindings.get(target) === 'const' &&
          !declaresAShape(declarator.id) &&
          !publishesItsOnlyName(name, target, module)
        )
          found.push({
            node: declarator,
            statementStart: statement,
            detail: `${name} is a second name for ${target}: use ${target}, or rename it where it is declared.`,
          });
      }
    if (
      node.type === 'TSTypeAliasDeclaration' &&
      !semanticNode(node.typeParameters) &&
      semanticNode(node.typeAnnotation) &&
      node.typeAnnotation.type === 'TSTypeReference' &&
      !semanticNode(node.typeAnnotation.typeArguments) &&
      identifierName(node.typeAnnotation.typeName) !== undefined
    ) {
      const name = identifierName(node.id);
      const target = identifierName(node.typeAnnotation.typeName);
      found.push({
        node,
        statementStart: statement,
        detail: `type ${name} is a second name for ${target}: use ${target}, or rename it where it is declared.`,
      });
    }
    if (node.type === 'ImportDeclaration' && ownModule(specifierSource(node)))
      for (const specifier of Array.isArray(node.specifiers) ? node.specifiers : []) {
        if (!semanticNode(specifier) || specifier.type !== 'ImportSpecifier') continue;
        const imported = exportedName(specifier.imported);
        const local = identifierName(specifier.local);
        if (imported === undefined || local === undefined || imported === local) continue;
        if (imported === 'default') continue;
        if (bindings.has(imported)) continue;
        found.push({
          node: specifier,
          statementStart: statement,
          detail: `${imported} is imported as ${local} with no other ${imported} in the module: import it by its name, or rename it where it is declared.`,
        });
      }
    if (node.type === 'ExportNamedDeclaration' && ownModule(specifierSource(node)))
      for (const specifier of Array.isArray(node.specifiers) ? node.specifiers : []) {
        if (!semanticNode(specifier)) continue;
        const local = exportedName(specifier.local);
        const exported = exportedName(specifier.exported);
        if (local === undefined || exported === undefined) continue;
        if (local === exported || local === 'default' || exported === 'default') continue;
        found.push({
          node: specifier,
          statementStart: statement,
          detail: `${local} is exported as ${exported}: export it by its name, or rename it where it is declared.`,
        });
      }
    for (const child of semanticChildren(node)) visit(child, statement);
  };
  visit(program, program.start ?? 0);
  return found;
}

/**
 * The second names a module gives what it already holds: `const A = B` for a `B` nothing assigns
 * again, `type A = B`, a module of the repository imported or exported under another name with no
 * collision to avoid. Each is one thing with two names, so a reader and a search find half of it.
 * A copy of a `let`, a parameter or a catch binding is a snapshot, not a second name, and a
 * package from elsewhere keeps its renames: its names are not ours to fix.
 */
export function nameAliases(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
): { aliases: NameAlias[]; idleExemptions: SourceComment[] } {
  const markers = comments.filter((comment) => ALIAS_MARKER.test(comment.value));
  const used = new Set<number>();
  const aliases: NameAlias[] = [];
  for (const candidate of candidates(program, moduleBindings(program))) {
    const start = candidate.node.start ?? 0;
    const excuse = attachedComments(
      source,
      markers,
      start,
      candidate.node.end ?? start,
      candidate.statementStart,
    );
    if (excuse.length > 0) {
      for (const comment of excuse) used.add(comment.start);
      continue;
    }
    aliases.push({ node: candidate.node, detail: candidate.detail });
  }
  return {
    aliases,
    idleExemptions: markers.filter((comment) => !used.has(comment.start)),
  };
}
