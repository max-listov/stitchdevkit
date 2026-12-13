import path from 'node:path';
import type { StrictSignalsProfile } from './passport-rules-schema.ts';
import {
  lineOf,
  memberName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';
import { TEST_FILE } from './semantic-test-weakening.ts';
import { zodProvenance } from './zod-provenance.ts';

interface StrictSignalFinding {
  rule: 'strict-object-on-external-reader' | 'unexplained-collector-fallback';
  severity: 'error';
  file: string;
  line: number;
  snippet: string;
  detail: string;
}

const STRICT_EXTERNAL_MARKER = /(?:^|[\s*])strict-external\s*:\s*\S/;
/** A collector fallback is excused by saying what it tolerates, as `// tolerates: <reason>`; any other comment is not a reason. */
/** `// tolerates: <reason>`: the one way a source says an outcome is accepted on purpose. */
export const TOLERATES_MARKER = /(?:^|[\s*])tolerates\s*:\s*\S/;
const PROFILE_FIELDS: readonly (keyof StrictSignalsProfile)[] = [
  'externalReaders',
  'collectors',
];
/** Sources the profile judges: scripts and modules of every JS/TS flavour, not declarations and not tests. */
const STRICT_SIGNAL_SOURCE = /(?<!\.d)\.[cm]?[jt]sx?$/;
const STATEMENT_TYPES = new Set([
  'VariableDeclaration',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'ExpressionStatement',
  'ReturnStatement',
  'ThrowStatement',
  'IfStatement',
  'ForStatement',
  'ForOfStatement',
  'ForInStatement',
  'WhileStatement',
  'DoWhileStatement',
  'TryStatement',
  'SwitchStatement',
  'FunctionDeclaration',
  'ClassDeclaration',
]);

function normalizeRelative(root: string, file: string): string {
  return path
    .relative(path.resolve(root), path.resolve(file))
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

function matchesPrefix(relativeFile: string, raw: string): boolean {
  const normalized = raw.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized === '') return false;
  return relativeFile === normalized || relativeFile.startsWith(`${normalized}/`);
}

function matchesAnyPrefix(relativeFile: string, prefixes: readonly string[]): boolean {
  return prefixes.some((raw) => matchesPrefix(relativeFile, raw));
}

/** Whether the profile judges this file at all: a JS/TS source that is neither a declaration nor a test. */
export function isStrictSignalSubject(file: string): boolean {
  return STRICT_SIGNAL_SOURCE.test(file) && !TEST_FILE.test(file.replaceAll('\\', '/'));
}

/**
 * The declared prefixes that judge no file of the scan: a typo, a directory that moved, or a path
 * outside `rules.scan.roots`. Each would leave its profile switched on and silent forever, so the
 * caller refuses the declaration by naming them (`collectors[0] "src/colector"`).
 */
export function strictSignalPrefixesJudgingNothing(input: {
  root: string;
  files: readonly string[];
  profile: StrictSignalsProfile;
}): string[] {
  const subjects = input.files
    .filter(isStrictSignalSubject)
    .map((file) => normalizeRelative(input.root, file));
  return PROFILE_FIELDS.flatMap((field) =>
    (input.profile[field] ?? []).flatMap((prefix, index) =>
      subjects.some((file) => matchesPrefix(file, prefix))
        ? []
        : [`${field}[${index}] "${prefix}"`],
    ),
  );
}

function unwrapTypeWrappers(node: unknown): SemanticNode | null {
  let cursor: unknown = node;
  while (semanticNode(cursor)) {
    if (
      cursor.type === 'ParenthesizedExpression' ||
      cursor.type === 'TSAsExpression' ||
      cursor.type === 'TSSatisfiesExpression' ||
      cursor.type === 'TSNonNullExpression' ||
      cursor.type === 'TSTypeAssertion'
    ) {
      cursor = cursor.expression;
      continue;
    }
    return cursor;
  }
  return null;
}

function isEmptyArrayExpression(node: unknown): boolean {
  const inner = unwrapTypeWrappers(node);
  return (
    inner !== null &&
    inner.type === 'ArrayExpression' &&
    Array.isArray(inner.elements) &&
    inner.elements.length === 0
  );
}

function tolerated(comments: readonly SourceComment[]): boolean {
  return comments.some((comment) => TOLERATES_MARKER.test(comment.value));
}

function isEmptyObjectExpression(node: unknown): boolean {
  const inner = unwrapTypeWrappers(node);
  return (
    inner !== null &&
    inner.type === 'ObjectExpression' &&
    Array.isArray(inner.properties) &&
    inner.properties.length === 0
  );
}

/** `x ?? []`, `x || []`, `x ?? {}` and `x || {}`: a missing or failed list or record read as an empty one. */
function emptyCollectionFallback(node: SemanticNode): string | null {
  if (node.type !== 'LogicalExpression') return null;
  if (node.operator !== '??' && node.operator !== '||') return null;
  if (isEmptyArrayExpression(node.right)) return `${node.operator} []`;
  if (isEmptyObjectExpression(node.right)) return `${node.operator} {}`;
  return null;
}

function isEmptyOrNullishDefault(node: unknown): boolean {
  const inner = unwrapTypeWrappers(node);
  if (inner === null) return false;
  if (isEmptyArrayExpression(inner) || isEmptyObjectExpression(inner)) return true;
  if (inner.type === 'Literal' && inner.value === null) return true;
  if (inner.type === 'Identifier' && inner.name === 'undefined') return true;
  if (inner.type === 'UnaryExpression' && inner.operator === 'void') return true;
  return false;
}

/** Matches single-statement catches returning/assigning an empty/null default (bare empty `{}` is owned by `silent-catch`). */
function isEmptyDefaultCatchBody(block: SemanticNode): boolean {
  if (block.type !== 'BlockStatement' || !Array.isArray(block.body)) return false;
  if (block.body.length !== 1) return false;
  const only = block.body[0];
  if (!semanticNode(only)) return false;
  if (only.type === 'ReturnStatement') {
    return (
      only.argument === null ||
      only.argument === undefined ||
      isEmptyOrNullishDefault(only.argument)
    );
  }
  if (
    only.type === 'ExpressionStatement' &&
    semanticNode(only.expression) &&
    only.expression.type === 'AssignmentExpression' &&
    isEmptyOrNullishDefault(only.expression.right)
  ) {
    return true;
  }
  return false;
}

function isEmptyFallbackHandler(callback: unknown): boolean {
  if (!semanticNode(callback)) return false;
  if (
    callback.type !== 'ArrowFunctionExpression' &&
    callback.type !== 'FunctionExpression'
  ) {
    return false;
  }
  if (!semanticNode(callback.body)) return false;
  return isEmptyOrNullishDefault(callback.body) || isEmptyDefaultCatchBody(callback.body);
}

function inspectExternalReaders(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
  file: string,
  findings: StrictSignalFinding[],
): void {
  const resolve = zodProvenance(program);
  function visit(node: SemanticNode, enclosingStatementStart: number | undefined): void {
    const nextStatementStart = STATEMENT_TYPES.has(node.type)
      ? (node.start ?? enclosingStatementStart)
      : enclosingStatementStart;
    if (node.type === 'CallExpression' && semanticNode(node.callee)) {
      const callee = node.callee;
      const method = memberName(callee);
      let matched: string | null = null;
      if (callee.type === 'MemberExpression') {
        const receiver = resolve(callee.object);
        if (receiver?.kind === 'namespace' && method === 'strictObject') {
          matched = 'z.strictObject()';
        } else if (receiver?.kind === 'schema' && method === 'strict') {
          matched = '.strict()';
        }
      } else {
        const factory = resolve(callee);
        if (factory?.kind === 'factory' && factory.name === 'strictObject') {
          matched = 'strictObject()';
        }
      }
      if (matched !== null) {
        const start = node.start ?? 0;
        const end = node.end ?? start;
        const excused = attachedComments(
          source,
          comments,
          start,
          end,
          nextStatementStart,
        ).some((comment) => STRICT_EXTERNAL_MARKER.test(comment.value));
        if (!excused) {
          findings.push({
            rule: 'strict-object-on-external-reader',
            severity: 'error',
            file,
            line: lineOf(source, start),
            snippet: snippetAt(source, start, end),
            detail: `Avoid ${matched} on external data readers (use z.object() or z.looseObject(), or document why with // strict-external: <reason>).`,
          });
        }
      }
    }
    for (const child of semanticChildren(node)) visit(child, nextStatementStart);
  }
  visit(program, undefined);
}

function inspectCollectors(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
  file: string,
  findings: StrictSignalFinding[],
): void {
  function visit(node: SemanticNode, enclosingStatementStart: number | undefined): void {
    const nextStatementStart = STATEMENT_TYPES.has(node.type)
      ? (node.start ?? enclosingStatementStart)
      : enclosingStatementStart;
    const fallback = emptyCollectionFallback(node);
    if (fallback !== null) {
      /* Anchor strictly at the operator + RHS so comments inside a multi-line LHS do not excuse the fallback. */
      const leftEnd = semanticNode(node.left)
        ? (node.left.end ?? node.start ?? 0)
        : (node.start ?? 0);
      const operatorIndex = source.indexOf(String(node.operator), leftEnd);
      const anchorStart =
        operatorIndex !== -1 && operatorIndex < (node.end ?? source.length)
          ? operatorIndex
          : leftEnd;
      const anchorEnd = node.end ?? anchorStart;
      const statementForFallback =
        nextStatementStart !== undefined &&
        lineOf(source, nextStatementStart) === lineOf(source, anchorStart)
          ? nextStatementStart
          : undefined;
      if (
        !tolerated(
          attachedComments(
            source,
            comments,
            anchorStart,
            anchorEnd,
            statementForFallback,
          ),
        )
      ) {
        findings.push({
          rule: 'unexplained-collector-fallback',
          severity: 'error',
          file,
          line: lineOf(source, anchorStart),
          snippet: snippetAt(source, anchorStart, anchorEnd),
          detail: `Collector fallback \`${fallback}\` hides missing or failed external data as an empty value; handle unavailability explicitly or say what it tolerates with // tolerates: <reason>.`,
        });
      }
    } else if (
      node.type === 'CatchClause' &&
      semanticNode(node.body) &&
      isEmptyDefaultCatchBody(node.body)
    ) {
      const start = node.start ?? 0;
      const end = node.end ?? start;
      if (!tolerated(attachedComments(source, comments, start, end))) {
        findings.push({
          rule: 'unexplained-collector-fallback',
          severity: 'error',
          file,
          line: lineOf(source, start),
          snippet: snippetAt(source, start, end),
          detail:
            'Collector catch collapses a failure into an empty or null default without explanation; surface the error or say what it tolerates with // tolerates: <reason>.',
        });
      }
    } else if (node.type === 'CallExpression' && semanticNode(node.callee)) {
      const method = memberName(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      const handler =
        method === 'catch' ? args[0] : method === 'then' ? args[1] : undefined;
      if (handler !== undefined && isEmptyFallbackHandler(handler)) {
        /* Anchor at `.catch(...)` / rejection handler so comments inside a multi-line receiver chain do not excuse it. */
        const propStart =
          semanticNode(node.callee.property) && node.callee.property.start !== undefined
            ? node.callee.property.start
            : (node.start ?? 0);
        const anchorStart =
          method === 'then' && semanticNode(handler) && handler.start !== undefined
            ? handler.start
            : propStart;
        const anchorEnd = node.end ?? anchorStart;
        const statementForCall =
          nextStatementStart !== undefined &&
          lineOf(source, nextStatementStart) === lineOf(source, anchorStart)
            ? nextStatementStart
            : undefined;
        if (
          !tolerated(
            attachedComments(source, comments, anchorStart, anchorEnd, statementForCall),
          )
        ) {
          findings.push({
            rule: 'unexplained-collector-fallback',
            severity: 'error',
            file,
            line: lineOf(source, anchorStart),
            snippet: snippetAt(source, anchorStart, anchorEnd),
            detail:
              method === 'then'
                ? 'Collector `.then(..., onRejected)` collapses a failure into an empty or null default without explanation; surface the error or say what it tolerates with // tolerates: <reason>.'
                : 'Collector `.catch(...)` collapses a failure into an empty or null default without explanation; surface the error or say what it tolerates with // tolerates: <reason>.',
          });
        }
      }
    }
    for (const child of semanticChildren(node)) visit(child, nextStatementStart);
  }
  visit(program, undefined);
}

/**
 * Evaluates opt-in `rules.strictSignals` checks for one already-parsed source file the profile
 * judges (`isStrictSignalSubject`).
 *
 * Returns `[]` whenever `profile` is absent or the file does not match any declared prefix,
 * ensuring zero false positives on internal contracts and on repositories without the profile.
 */
export function findStrictSignalFindings(input: {
  root: string;
  file: string;
  source: string;
  program: SemanticNode;
  comments: readonly SourceComment[];
  profile: StrictSignalsProfile | undefined;
}): StrictSignalFinding[] {
  if (input.profile === undefined) return [];
  const relativeFile = normalizeRelative(input.root, input.file);
  const checkExternal =
    input.profile.externalReaders !== undefined &&
    matchesAnyPrefix(relativeFile, input.profile.externalReaders);
  const checkCollector =
    input.profile.collectors !== undefined &&
    matchesAnyPrefix(relativeFile, input.profile.collectors);
  if (!checkExternal && !checkCollector) return [];

  const findings: StrictSignalFinding[] = [];
  if (checkExternal) {
    inspectExternalReaders(
      input.program,
      input.source,
      input.comments,
      input.file,
      findings,
    );
  }
  if (checkCollector) {
    inspectCollectors(input.program, input.source, input.comments, input.file, findings);
  }
  return findings;
}
