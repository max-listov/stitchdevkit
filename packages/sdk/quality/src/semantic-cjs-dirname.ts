import {
  identifierName,
  lineOf,
  type SemanticNode,
  type SourceComment,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';
import {
  collectDirectLexicalBindings,
  collectHoistedVars,
  collectPatternBindings,
  FUNCTION_NODE_TYPES,
  isEsmSubjectFile,
  type PackageModuleType,
} from './semantic-cjs-dirname-scope.ts';

/**
 * Flags free references to CJS globals `__dirname` and `__filename` in ESM source modules.
 * Bundlers such as `bun build --target bun` replace CJS `__dirname`/`__filename` with literal
 * absolute paths of the build directory, which break with ENOENT once the transient build
 * workspace is cleared or the bundle is relocated.
 */

const CJS_DIRNAME_GLOBALS = new Set(['__dirname', '__filename']);
const CJS_DIRNAME_MARKER = /^[\s*]*cjs-dirname\s*:\s*\S/;

const STATEMENT_TYPES = new Set([
  'VariableDeclaration',
  'ExpressionStatement',
  'ReturnStatement',
  'ThrowStatement',
  'IfStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'SwitchStatement',
  'TryStatement',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'TSExportAssignment',
]);

const RUNTIME_TS_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSExportAssignment',
]);

export interface CjsDirnameHit {
  readonly line: number;
  readonly snippet: string;
  readonly detail: string;
}

interface DirnameWalkContext {
  readonly source: string;
  readonly comments: readonly SourceComment[];
  readonly hits: CjsDirnameHit[];
  readonly usedExemptions: Set<number>;
  readonly scopes: Set<string>[];
}

function isShadowed(context: DirnameWalkContext, name: string): boolean {
  return context.scopes.some((scope) => scope.has(name));
}

function recordDirnameReference(
  context: DirnameWalkContext,
  node: SemanticNode,
  statementStart: number,
): void {
  const name = identifierName(node);
  if (name === undefined || !CJS_DIRNAME_GLOBALS.has(name) || isShadowed(context, name))
    return;
  const start = node.start ?? 0;
  const end = node.end ?? start;
  const attached = attachedComments(
    context.source,
    context.comments,
    start,
    end,
    statementStart,
  );
  const exemption = attached.find((comment) => CJS_DIRNAME_MARKER.test(comment.value));
  if (exemption !== undefined) {
    context.usedExemptions.add(exemption.start);
    return;
  }
  context.hits.push({
    line: lineOf(context.source, start),
    snippet: snippetAt(context.source, start, end),
    detail: `CJS global ${name} in ESM source is statically baked to an absolute build path by bundlers such as bun build; use import.meta.dir / import.meta.url or static import ... with { type: 'text' }, or document // cjs-dirname: <reason>.`,
  });
}

function visitPatternDefaults(
  context: DirnameWalkContext,
  pattern: unknown,
  statementStart: number,
): void {
  if (!semanticNode(pattern)) return;
  switch (pattern.type) {
    case 'AssignmentPattern':
      visitPatternDefaults(context, pattern.left, statementStart);
      visitDirnameNode(context, pattern.right, statementStart);
      return;
    case 'RestElement':
      visitPatternDefaults(context, pattern.argument, statementStart);
      return;
    case 'ArrayPattern':
      if (Array.isArray(pattern.elements)) {
        for (const element of pattern.elements)
          visitPatternDefaults(context, element, statementStart);
      }
      return;
    case 'ObjectPattern':
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!semanticNode(prop)) continue;
          if (prop.type === 'Property') {
            if (prop.computed === true)
              visitDirnameNode(context, prop.key, statementStart);
            visitPatternDefaults(context, prop.value, statementStart);
          } else {
            visitPatternDefaults(context, prop, statementStart);
          }
        }
      }
      return;
    case 'TSParameterProperty':
      visitPatternDefaults(context, pattern.parameter, statementStart);
      return;
    default:
      return;
  }
}

function visitFunctionScope(
  context: DirnameWalkContext,
  node: SemanticNode,
  statementStart: number,
): void {
  const paramScope = new Set<string>();
  if (node.type === 'FunctionExpression') {
    const name = identifierName(node.id);
    if (name !== undefined) paramScope.add(name);
  }
  if (Array.isArray(node.params)) {
    for (const param of node.params) collectPatternBindings(param, paramScope);
  }
  context.scopes.push(paramScope);
  if (Array.isArray(node.params)) {
    for (const param of node.params) visitPatternDefaults(context, param, statementStart);
  }
  const bodyScope = new Set<string>();
  if (semanticNode(node.body)) {
    collectHoistedVars(node.body, bodyScope);
    if (node.body.type === 'BlockStatement' && Array.isArray(node.body.body)) {
      collectDirectLexicalBindings(node.body.body, bodyScope);
    }
  }
  context.scopes.push(bodyScope);
  if (semanticNode(node.body)) {
    if (node.body.type === 'BlockStatement' && Array.isArray(node.body.body)) {
      for (const stmt of node.body.body) visitDirnameNode(context, stmt, statementStart);
    } else {
      visitDirnameNode(context, node.body, statementStart);
    }
  }
  context.scopes.pop();
  context.scopes.pop();
}

function visitTsNode(
  context: DirnameWalkContext,
  raw: SemanticNode,
  statementStart: number,
): void {
  if (raw.declare === true) return;
  if (RUNTIME_TS_WRAPPERS.has(raw.type)) {
    visitDirnameNode(context, raw.expression, statementStart);
    return;
  }
  if (raw.type === 'TSEnumDeclaration') {
    const members =
      semanticNode(raw.body) && Array.isArray(raw.body.members)
        ? raw.body.members
        : Array.isArray(raw.members)
          ? raw.members
          : [];
    for (const member of members) {
      if (semanticNode(member))
        visitDirnameNode(context, member.initializer, statementStart);
    }
    return;
  }
  if (raw.type === 'TSModuleDeclaration') {
    visitDirnameNode(context, raw.body, statementStart);
    return;
  }
  if (raw.type === 'TSModuleBlock' && Array.isArray(raw.body)) {
    const moduleScope = new Set<string>();
    collectHoistedVars(raw.body, moduleScope);
    collectDirectLexicalBindings(raw.body, moduleScope);
    context.scopes.push(moduleScope);
    for (const stmt of raw.body) {
      const start = semanticNode(stmt) ? (stmt.start ?? statementStart) : statementStart;
      visitDirnameNode(context, stmt, start);
    }
    context.scopes.pop();
  }
}

function visitDirnameNode(
  context: DirnameWalkContext,
  raw: unknown,
  enclosingStatementStart: number,
): void {
  if (Array.isArray(raw)) {
    for (const item of raw) visitDirnameNode(context, item, enclosingStatementStart);
    return;
  }
  if (!semanticNode(raw)) return;

  const statementStart = STATEMENT_TYPES.has(raw.type)
    ? (raw.start ?? enclosingStatementStart)
    : enclosingStatementStart;

  if (raw.type === 'Identifier') {
    recordDirnameReference(context, raw, statementStart);
    return;
  }
  if (raw.type.startsWith('TS')) {
    visitTsNode(context, raw, statementStart);
    return;
  }
  if (raw.declare === true) return;
  if (FUNCTION_NODE_TYPES.has(raw.type)) {
    visitFunctionScope(context, raw, statementStart);
    return;
  }
  if (raw.type === 'StaticBlock' || raw.type === 'BlockStatement') {
    const blockScope = new Set<string>();
    if (raw.type === 'StaticBlock') collectHoistedVars(raw.body, blockScope);
    if (Array.isArray(raw.body)) collectDirectLexicalBindings(raw.body, blockScope);
    context.scopes.push(blockScope);
    visitDirnameNode(context, raw.body, statementStart);
    context.scopes.pop();
    return;
  }
  if (raw.type === 'ForStatement') {
    const loopScope = new Set<string>();
    if (semanticNode(raw.init)) collectDirectLexicalBindings([raw.init], loopScope);
    context.scopes.push(loopScope);
    visitDirnameNode(context, raw.init, statementStart);
    visitDirnameNode(context, raw.test, statementStart);
    visitDirnameNode(context, raw.update, statementStart);
    visitDirnameNode(context, raw.body, statementStart);
    context.scopes.pop();
    return;
  }
  if (raw.type === 'ForInStatement' || raw.type === 'ForOfStatement') {
    const loopScope = new Set<string>();
    if (semanticNode(raw.left)) collectDirectLexicalBindings([raw.left], loopScope);
    context.scopes.push(loopScope);
    visitDirnameNode(context, raw.left, statementStart);
    visitDirnameNode(context, raw.right, statementStart);
    visitDirnameNode(context, raw.body, statementStart);
    context.scopes.pop();
    return;
  }
  if (raw.type === 'SwitchStatement') {
    visitDirnameNode(context, raw.discriminant, statementStart);
    const switchScope = new Set<string>();
    if (Array.isArray(raw.cases)) {
      for (const clause of raw.cases) {
        if (semanticNode(clause) && Array.isArray(clause.consequent)) {
          collectDirectLexicalBindings(clause.consequent, switchScope);
        }
      }
    }
    context.scopes.push(switchScope);
    visitDirnameNode(context, raw.cases, statementStart);
    context.scopes.pop();
    return;
  }
  if (raw.type === 'CatchClause') {
    const catchScope = new Set<string>();
    collectPatternBindings(raw.param, catchScope);
    context.scopes.push(catchScope);
    visitPatternDefaults(context, raw.param, statementStart);
    visitDirnameNode(context, raw.body, statementStart);
    context.scopes.pop();
    return;
  }
  if (raw.type === 'ClassDeclaration' || raw.type === 'ClassExpression') {
    const classScope = new Set<string>();
    if (raw.type === 'ClassExpression') {
      const name = identifierName(raw.id);
      if (name !== undefined) classScope.add(name);
    }
    context.scopes.push(classScope);
    visitDirnameNode(context, raw.decorators, statementStart);
    visitDirnameNode(context, raw.superClass, statementStart);
    visitDirnameNode(context, raw.body, statementStart);
    context.scopes.pop();
    return;
  }
  if (raw.type === 'VariableDeclarator') {
    visitPatternDefaults(context, raw.id, statementStart);
    visitDirnameNode(context, raw.init, statementStart);
    return;
  }
  if (raw.type === 'MemberExpression') {
    visitDirnameNode(context, raw.object, statementStart);
    if (raw.computed === true) visitDirnameNode(context, raw.property, statementStart);
    return;
  }
  if (raw.type === 'Property') {
    if (raw.computed === true) visitDirnameNode(context, raw.key, statementStart);
    visitDirnameNode(context, raw.value, statementStart);
    return;
  }
  if (
    raw.type === 'MethodDefinition' ||
    raw.type === 'PropertyDefinition' ||
    raw.type === 'AccessorProperty'
  ) {
    visitDirnameNode(context, raw.decorators, statementStart);
    if (raw.computed === true) visitDirnameNode(context, raw.key, statementStart);
    visitDirnameNode(context, raw.value, statementStart);
    return;
  }
  if (raw.type === 'LabeledStatement') {
    visitDirnameNode(context, raw.body, statementStart);
    return;
  }
  if (
    raw.type === 'BreakStatement' ||
    raw.type === 'ContinueStatement' ||
    raw.type === 'ImportDeclaration' ||
    raw.type === 'ExportAllDeclaration'
  ) {
    return;
  }
  if (raw.type === 'ExportNamedDeclaration') {
    if (raw.exportKind === 'type') return;
    if (raw.declaration) {
      visitDirnameNode(context, raw.declaration, statementStart);
    } else if (raw.source === null && Array.isArray(raw.specifiers)) {
      for (const spec of raw.specifiers) {
        if (semanticNode(spec) && spec.exportKind !== 'type') {
          visitDirnameNode(context, spec.local, statementStart);
        }
      }
    }
    return;
  }
  if (raw.type === 'ExportDefaultDeclaration') {
    visitDirnameNode(context, raw.declaration, statementStart);
    return;
  }

  for (const [key, child] of Object.entries(raw)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    visitDirnameNode(context, child, statementStart);
  }
}

export function findCjsDirnameFindings(input: {
  file: string;
  root?: string;
  source: string;
  program: SemanticNode;
  comments: readonly SourceComment[];
  packageTypeCache?: Map<string, PackageModuleType>;
}): CjsDirnameHit[] {
  const packageTypeCache = input.packageTypeCache ?? new Map<string, PackageModuleType>();
  if (
    !isEsmSubjectFile({
      file: input.file,
      ...(input.root === undefined ? {} : { root: input.root }),
      program: input.program,
      packageTypeCache,
    })
  ) {
    return [];
  }

  const context: DirnameWalkContext = {
    source: input.source,
    comments: input.comments,
    hits: [],
    usedExemptions: new Set<number>(),
    scopes: [],
  };

  const programScope = new Set<string>();
  collectHoistedVars(input.program, programScope);
  if (Array.isArray(input.program.body)) {
    collectDirectLexicalBindings(input.program.body, programScope);
  }
  context.scopes.push(programScope);
  if (Array.isArray(input.program.body)) {
    for (const stmt of input.program.body) {
      const start = semanticNode(stmt) ? (stmt.start ?? 0) : 0;
      visitDirnameNode(context, stmt, start);
    }
  }
  context.scopes.pop();

  for (const comment of input.comments) {
    if (
      CJS_DIRNAME_MARKER.test(comment.value) &&
      !context.usedExemptions.has(comment.start)
    ) {
      context.hits.push({
        line: lineOf(input.source, comment.start),
        snippet: snippetAt(input.source, comment.start, comment.end),
        detail:
          'This // cjs-dirname: reason excuses no __dirname/__filename reference: remove it.',
      });
    }
  }

  return context.hits;
}
