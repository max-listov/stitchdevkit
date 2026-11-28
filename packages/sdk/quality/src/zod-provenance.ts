import {
  identifierName,
  memberName,
  type SemanticNode,
  semanticChildren,
  semanticNode,
} from './semantic-ast.ts';

type Provenance =
  | { kind: 'namespace' }
  | { kind: 'factory'; name: string }
  | { kind: 'schema'; name: string };
interface Binding {
  scope: Scope;
  node: SemanticNode;
  initial?: SemanticNode;
  imported?: string;
  projection?: string;
  mutable: boolean;
}
interface Scope {
  parent?: Scope;
  function: boolean;
  bindings: Map<string, Binding>;
}
const FUNCTIONS = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);
const FACTORIES = new Set([
  'string',
  'number',
  'int',
  'int32',
  'float32',
  'float64',
  'boolean',
  'bigint',
  'symbol',
  'undefined',
  'null',
  'void',
  'any',
  'unknown',
  'never',
  'object',
  'strictObject',
  'looseObject',
  'array',
  'tuple',
  'union',
  'discriminatedUnion',
  'intersection',
  'record',
  'partialRecord',
  'map',
  'set',
  'enum',
  'nativeEnum',
  'literal',
  'date',
  'function',
  'lazy',
  'promise',
  'custom',
  'instanceof',
  'templateLiteral',
  'file',
  'nan',
  'preprocess',
  'codec',
  'catch',
  'success',
  'email',
  'url',
  'uuid',
  'cuid',
  'cuid2',
  'nanoid',
  'ulid',
  'jwt',
  'emoji',
  'guid',
  'optional',
  'nullable',
  'nullish',
  'nonoptional',
  'readonly',
  'pipe',
  'prefault',
  'base64',
  'base64url',
  'xid',
  'ksuid',
  'ipv4',
  'ipv6',
  'cidrv4',
  'cidrv6',
  'e164',
  'uuidv4',
  'uuidv6',
  'uuidv7',
  'datetime',
  'time',
  'duration',
]);
const SCHEMA_METHODS = new Set([
  'optional',
  'nullable',
  'nullish',
  'nonoptional',
  'array',
  'or',
  'and',
  'transform',
  'pipe',
  'brand',
  'readonly',
  'describe',
  'meta',
  'refine',
  'superRefine',
  'check',
  'overwrite',
  'default',
  'prefault',
  'catch',
  'unwrap',
  'removeDefault',
  'removeCatch',
  'extend',
  'safeExtend',
  'merge',
  'pick',
  'omit',
  'partial',
  'required',
  'passthrough',
  'strict',
  'strip',
  'loose',
  'catchall',
  'keyof',
  'element',
  'min',
  'max',
  'length',
  'nonempty',
  'email',
  'url',
  'uuid',
  'jwt',
  'emoji',
  'guid',
  'nanoid',
  'cuid',
  'cuid2',
  'ulid',
  'base64',
  'base64url',
  'xid',
  'ksuid',
  'ipv4',
  'ipv6',
  'cidrv4',
  'cidrv6',
  'e164',
  'uuidv4',
  'uuidv6',
  'uuidv7',
  'datetime',
  'date',
  'time',
  'duration',
  'regex',
  'includes',
  'startsWith',
  'endsWith',
  'trim',
  'toLowerCase',
  'toUpperCase',
  'int',
  'safe',
  'finite',
  'positive',
  'negative',
  'nonnegative',
  'nonpositive',
  'multipleOf',
]);

/** File-local immutable bindings only; unknown imports, calls and mutable bindings prove nothing. */
export function zodProvenance(program: SemanticNode) {
  const scopes = new WeakMap<SemanticNode, Scope>();
  const root: Scope = { function: true, bindings: new Map() };
  function bind(
    pattern: unknown,
    scope: Scope,
    node: SemanticNode,
    initial?: SemanticNode,
    imported?: string,
    mutable = false,
  ): void {
    if (!semanticNode(pattern)) return;
    const name = identifierName(pattern);
    if (name) {
      scope.bindings.set(name, { scope, node, initial, imported, mutable });
    } else if (pattern.type === 'ObjectPattern' && Array.isArray(pattern.properties)) {
      for (const property of pattern.properties) {
        if (!semanticNode(property)) continue;
        const local = identifierName(property.value);
        const key = identifierName(property.key);
        if (local && key)
          scope.bindings.set(local, {
            scope,
            node,
            initial,
            imported,
            mutable,
            projection: key,
          });
        else bind(property.value, scope, node, undefined, undefined, true);
      }
    } else if (pattern.type === 'TSParameterProperty') {
      bind(pattern.parameter, scope, node, undefined, undefined, true);
    } else if (pattern.type === 'AssignmentPattern') {
      bind(pattern.left, scope, node, undefined, undefined, true);
    } else if (pattern.type === 'RestElement') {
      bind(pattern.argument, scope, node, undefined, undefined, true);
    } else if (pattern.type === 'ArrayPattern' && Array.isArray(pattern.elements)) {
      for (const child of pattern.elements)
        bind(child, scope, node, undefined, undefined, true);
    }
  }
  function build(node: SemanticNode, parent: Scope, functionBody = false): void {
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      bind(node.id, parent, node, undefined, undefined, true);
    }
    const creates =
      node.type === 'BlockStatement' ||
      node.type === 'CatchClause' ||
      node.type === 'ForStatement' ||
      node.type === 'ForOfStatement' ||
      node.type === 'ForInStatement' ||
      node.type === 'SwitchStatement' ||
      node.type === 'TSModuleBlock' ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression' ||
      FUNCTIONS.has(node.type);
    const scope: Scope = creates
      ? {
          parent,
          function: FUNCTIONS.has(node.type) || functionBody,
          bindings: new Map(),
        }
      : parent;
    scopes.set(node, scope);
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression')
      bind(node.id, scope, node, undefined, undefined, true);
    if (FUNCTIONS.has(node.type)) {
      if (node.type === 'FunctionExpression')
        bind(node.id, scope, node, undefined, undefined, true);
      if (Array.isArray(node.params))
        for (const parameter of node.params)
          bind(parameter, scope, node, undefined, undefined, true);
    }
    if (node.type === 'CatchClause')
      bind(node.param, scope, node, undefined, undefined, true);
    if (node.type === 'ImportDeclaration' && Array.isArray(node.specifiers)) {
      const from =
        semanticNode(node.source) && typeof node.source.value === 'string'
          ? node.source.value
          : '';
      for (const specifier of node.specifiers) {
        if (!semanticNode(specifier)) continue;
        const imported = /^zod(?:\/mini|\/v4(?:\/(?:classic|mini))?)?$/.test(from)
          ? specifier.type === 'ImportSpecifier'
            ? identifierName(specifier.imported)
            : 'z'
          : undefined;
        bind(specifier.local, scope, specifier, undefined, imported);
      }
    }
    if (node.type === 'VariableDeclaration' && Array.isArray(node.declarations)) {
      for (const declarator of node.declarations)
        if (semanticNode(declarator)) {
          bind(
            declarator.id,
            node.kind === 'var' ? functionScope(scope) : scope,
            declarator,
            semanticNode(declarator.init) ? declarator.init : undefined,
            undefined,
            node.kind !== 'const',
          );
        }
    }
    for (const child of semanticChildren(node)) {
      // Case bindings share one scope, but the discriminant is evaluated outside it.
      build(
        child,
        node.type === 'SwitchStatement' && child === node.discriminant ? parent : scope,
        FUNCTIONS.has(node.type) &&
          child === node.body &&
          child.type === 'BlockStatement',
      );
    }
  }
  // Function-scoped mutable bindings shadow imports without acquiring schema provenance.
  function functionScope(scope: Scope): Scope {
    let current = scope;
    while (!current.function && current.parent) current = current.parent;
    return current;
  }
  build(program, root);
  function lookup(name: string, scope: Scope): Binding | undefined {
    return (
      scope.bindings.get(name) ?? (scope.parent ? lookup(name, scope.parent) : undefined)
    );
  }
  function member(
    value: Provenance | undefined,
    name: string | undefined,
  ): Provenance | undefined {
    if (!value || !name) return undefined;
    if (value.kind === 'namespace') {
      if (name === 'z' || name === 'default' || name === 'coerce' || name === 'iso')
        return value;
      return FACTORIES.has(name) ? { kind: 'factory', name } : undefined;
    }
    return undefined;
  }
  function resolve(node: unknown, seen = new Set<Binding>()): Provenance | undefined {
    if (!semanticNode(node)) return undefined;
    const scope = scopes.get(node) ?? root;
    if (node.type === 'Identifier') {
      const name = identifierName(node);
      const binding = name ? lookup(name, scope) : undefined;
      if (!binding || binding.mutable || seen.has(binding)) return undefined;
      if (binding.imported)
        return binding.imported === 'z'
          ? { kind: 'namespace' }
          : FACTORIES.has(binding.imported)
            ? { kind: 'factory', name: binding.imported }
            : undefined;
      if ((node.start ?? 0) < (binding.node.start ?? 0)) return undefined;
      seen.add(binding);
      const value = resolve(binding.initial, seen);
      return binding.projection ? member(value, binding.projection) : value;
    }
    if (node.type === 'MemberExpression')
      return member(resolve(node.object, seen), memberName(node));
    if (node.type === 'CallExpression' && semanticNode(node.callee)) {
      const callee = node.callee;
      if (callee.type === 'MemberExpression') {
        const receiver = resolve(callee.object, seen);
        const name = memberName(callee);
        if (receiver?.kind === 'schema') {
          if (
            name === 'meta' &&
            Array.isArray(node.arguments) &&
            node.arguments.length === 0
          )
            return undefined;
          return name && SCHEMA_METHODS.has(name) ? receiver : undefined;
        }
        const factory = member(receiver, name);
        return factory?.kind === 'factory'
          ? { kind: 'schema', name: factory.name }
          : undefined;
      }
      const factory = resolve(callee, seen);
      return factory?.kind === 'factory'
        ? { kind: 'schema', name: factory.name }
        : undefined;
    }
    if (
      node.type === 'TSAsExpression' ||
      node.type === 'TSSatisfiesExpression' ||
      node.type === 'TSNonNullExpression' ||
      node.type === 'ParenthesizedExpression'
    ) {
      return resolve(node.expression, seen);
    }
    return undefined;
  }
  return resolve;
}
