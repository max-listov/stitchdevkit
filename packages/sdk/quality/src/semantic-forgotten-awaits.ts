import { parseSync } from 'oxc-parser';
import {
  identifierName,
  lineOf,
  memberName,
  type SemanticNode,
  type SourceComment,
  semanticChildren,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';
import { FUNCTION_NODE_TYPES } from './semantic-cjs-dirname-scope.ts';
import {
  isStatement,
  type MarkedCandidate,
  type MarkedHit,
  unexplainedHits,
} from './semantic-marked-hits.ts';
import { textInSource, type WrittenText } from './semantic-text-program.ts';

const MARKER = 'held-open';
const SETTLING = new Set(['rejects', 'resolves']);
const THROWING = new Set(['toThrow', 'toThrowError']);
/** What goes on with a promise by itself: such a chain is not a forgotten one. */
const HANDLING = new Set(['then', 'catch', 'finally']);
const FOREVER = /\bawait\s+new\s+Promise\b/g;
/** Calls that keep a process alive by what they open. An `unref()` changes nothing here: the wait still holds. */
const OPENING = new Set(['serve', 'listen', 'connect', 'spawn', 'fork', 'watch']);
const TIMERS = new Set(['setInterval', 'setTimeout']);

/** The values an expression statement computes and drops. */
function dropped(value: unknown): SemanticNode[] {
  if (!semanticNode(value)) return [];
  switch (value.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return dropped(value.expression);
    case 'UnaryExpression':
      return value.operator === 'void' ? dropped(value.argument) : [];
    case 'LogicalExpression':
      return dropped(value.right);
    case 'ConditionalExpression':
      return [...dropped(value.consequent), ...dropped(value.alternate)];
    case 'SequenceExpression':
      return Array.isArray(value.expressions) ? value.expressions.flatMap(dropped) : [];
    default:
      return [value];
  }
}

/** Whether a call is an assertion of Bun that answers with a promise: by its own words, not by types. */
function isAsyncAssertion(call: SemanticNode): boolean {
  if (call.type !== 'CallExpression' || !semanticNode(call.callee)) return false;
  const matcher = memberName(call.callee);
  if (matcher === undefined || HANDLING.has(matcher)) return false;
  let settles = false;
  let cursor: unknown = call.callee.object;
  while (semanticNode(cursor) && cursor.type === 'MemberExpression') {
    settles ||= SETTLING.has(memberName(cursor) ?? '');
    cursor = cursor.object;
  }
  if (!semanticNode(cursor) || cursor.type !== 'CallExpression') return false;
  if (identifierName(cursor.callee) !== 'expect') return false;
  if (settles) return true;
  const [subject] = Array.isArray(cursor.arguments) ? cursor.arguments : [];
  return (
    THROWING.has(matcher) &&
    semanticNode(subject) &&
    FUNCTION_NODE_TYPES.has(subject.type) &&
    subject.async === true
  );
}

/**
 * `expect(…).rejects`, `expect(…).resolves` and `expect(async () => …).toThrow()` as a statement of
 * their own. Since Bun 1.5 they answer with a promise: without `await` the lines below run first, on a
 * state the assertion was meant to see before them. Returned, kept or passed on, the promise is somebody's.
 */
export function forgottenAssertionAwaits(
  program: SemanticNode,
  source: string,
): MarkedHit[] {
  const hits: MarkedHit[] = [];
  const visit = (node: SemanticNode): void => {
    if (node.type === 'ExpressionStatement')
      for (const value of dropped(node.expression))
        if (isAsyncAssertion(value)) {
          const start = value.start ?? 0;
          hits.push({
            line: lineOf(source, start),
            snippet: snippetAt(source, start, value.end ?? start),
            detail: 'Write await before it, in an async function.',
          });
        }
    for (const child of semanticChildren(node)) visit(child);
  };
  visit(program);
  return hits;
}

/** `new Promise(() => {})`: nothing inside can ever settle it. */
function neverSettles(value: unknown): boolean {
  if (!semanticNode(value) || value.type !== 'NewExpression') return false;
  if (identifierName(value.callee) !== 'Promise') return false;
  const [executor] = Array.isArray(value.arguments) ? value.arguments : [];
  if (!semanticNode(executor) || !FUNCTION_NODE_TYPES.has(executor.type)) return false;
  const { body } = executor;
  if (!semanticNode(body)) return false;
  if (body.type === 'BlockStatement' || body.type === 'FunctionBody')
    return Array.isArray(body.body) && body.body.length === 0;
  return identifierName(body) === 'undefined';
}

/** Whether something the program opened before this place keeps its process alive, as far as its text says. */
function isHeldBefore(program: SemanticNode, place: number): boolean {
  const holds = (node: SemanticNode, inFunction: boolean): boolean => {
    if ((node.start ?? 0) >= place) return false;
    /* An input that is read holds the process until it ends. */
    if (memberName(node) === 'stdin') return true;
    if (node.type === 'CallExpression' && semanticNode(node.callee)) {
      const name = memberName(node.callee) ?? identifierName(node.callee) ?? '';
      if (OPENING.has(name) || (TIMERS.has(name) && !inFunction)) return true;
    }
    const inside = inFunction || FUNCTION_NODE_TYPES.has(node.type);
    return semanticChildren(node).some((child) => holds(child, inside));
  };
  return holds(program, false);
}

/** The waits without an end at the top level of a program that nothing visible keeps alive. */
function endlessWaits(
  program: SemanticNode,
): { node: SemanticNode; statement: number }[] {
  const found: { node: SemanticNode; statement: number }[] = [];
  const visit = (node: SemanticNode, statement: number): void => {
    if (FUNCTION_NODE_TYPES.has(node.type)) return;
    const own = isStatement(node) ? (node.start ?? statement) : statement;
    if (node.type === 'AwaitExpression' && neverSettles(node.argument))
      found.push({ node, statement: own });
    for (const child of semanticChildren(node)) visit(child, own);
  };
  visit(program, 0);
  return found.filter(({ node }) => !isHeldBefore(program, node.start ?? 0));
}

/** The place in the source of a wait found in a text: the literal of its line, at the same words. */
function placeInSource(
  written: WrittenText,
  offset: number,
  source: string,
): SemanticNode | null {
  let before = 0;
  for (const { text, node } of written.pieces) {
    if (offset < before + text.length) {
      if (!node) return null;
      const earlier = [...text.slice(0, offset - before).matchAll(FOREVER)].length;
      const start = node.start ?? 0;
      const end = node.end ?? start;
      const match = [...source.slice(start, end).matchAll(FOREVER)][earlier];
      return { type: node.type, start: start + (match?.index ?? 0), end };
    }
    before += text.length;
  }
  return null;
}

function parsedProgram(text: string): SemanticNode | null {
  const parsed = parseSync('program.mts', text);
  return parsed.errors.length === 0 && semanticNode(parsed.program)
    ? parsed.program
    : null;
}

function inTexts(program: SemanticNode, source: string): MarkedCandidate[] {
  const found = new Map<number, MarkedCandidate>();
  const visit = (node: SemanticNode, statement: number): void => {
    const own = isStatement(node) ? (node.start ?? statement) : statement;
    const written = textInSource(node);
    for (const variant of written?.variants ?? []) {
      if (variant.text.search(FOREVER) === -1) continue;
      const inner = parsedProgram(variant.text);
      for (const wait of inner ? endlessWaits(inner) : []) {
        const place = placeInSource(variant, wait.node.start ?? 0, source);
        if (place) found.set(place.start ?? 0, { node: place, statements: [own] });
      }
    }
    for (const child of written?.values ?? semanticChildren(node)) visit(child, own);
  };
  visit(program, 0);
  return [...found.values()];
}

/**
 * `await new Promise(() => {})` at the top level of a program, or of a program written as a text for
 * `bun -e` or a file. Since Bun 1.5 a process with nothing left to do ends there with code 13. What the
 * program visibly opened before it (a server, a socket, a timer, a child, its input) keeps it alive. Inside a function
 * such a wait belongs to its caller.
 */
export function endlessTopLevelWaits(
  program: SemanticNode,
  source: string,
  comments: readonly SourceComment[],
): MarkedHit[] {
  const own = endlessWaits(program).map(({ node, statement }) => ({
    node,
    statements: [statement],
  }));
  return unexplainedHits({
    source,
    comments,
    marker: MARKER,
    candidates:
      source.search(FOREVER) === -1 ? [] : [...own, ...inTexts(program, source)],
    detail: `Hold the process with setInterval(() => {}, 1_000), or say what holds it: // ${MARKER}: <reason>.`,
  });
}
