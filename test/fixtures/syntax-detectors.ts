import {
  type AstNode,
  child,
  children,
  identifierName,
  regexSource,
  stringField,
  stringValue,
  walk,
} from './source-syntax.ts';

/** Syntax-tree questions the primitive guards ask of a source: who is called, what is compared, what a literal holds. */

export type Detector = (program: AstNode) => AstNode[];

/** The name a call is made by: `f` of `f()` and `g` of `x.g()`. */
export function calledName(call: AstNode): string | null {
  const callee = child(call, 'callee');
  if (callee === null) return null;
  if (callee.type === 'MemberExpression' && callee.computed !== true)
    return identifierName(child(callee, 'property'));
  return identifierName(callee);
}

export function isCallOf(node: AstNode, name: string): boolean {
  return node.type === 'CallExpression' && calledName(node) === name;
}

export function argumentOf(call: AstNode, index: number): AstNode | null {
  return children(call, 'arguments')[index] ?? null;
}

/** Every node of the tree for which `matches` holds, with its ancestors. */
export function collect(
  program: AstNode,
  matches: (node: AstNode, ancestors: readonly AstNode[]) => boolean,
): AstNode[] {
  const found: AstNode[] = [];
  walk(program, (node, ancestors) => {
    if (matches(node, ancestors)) found.push(node);
  });
  return found;
}

const comparisons = new Set(['===', '!==', '==', '!=']);

export function comparesWith(node: AstNode, text: string): boolean {
  return (
    node.type === 'BinaryExpression' &&
    comparisons.has(stringField(node, 'operator') ?? '') &&
    (stringValue(child(node, 'left')) === text ||
      stringValue(child(node, 'right')) === text)
  );
}

/** The text a literal stands for: a string's value or a regular expression's source. */
export function literalText(node: AstNode): string | null {
  if (node.type !== 'Literal') return null;
  return regexSource(node) ?? stringValue(node);
}

/** The number a literal holds, or `null`. */
export function literalNumber(node: AstNode | null): number | null {
  return node?.type === 'Literal' && typeof node.value === 'number' ? node.value : null;
}

/** Whether an expression reads `.cause` of `walked` (or of anything, when `walked` is null). */
export function readsCauseOf(node: AstNode | null, walked: string | null): boolean {
  if (node === null) return false;
  let found = false;
  walk(node, (inner) => {
    if (inner.type === 'TSAsExpression' || found) return;
    if (
      inner.type === 'MemberExpression' &&
      inner.computed !== true &&
      identifierName(child(inner, 'property')) === 'cause'
    ) {
      const object = child(inner, 'object');
      const base =
        object?.type === 'TSAsExpression' ? child(object, 'expression') : object;
      if (walked === null || identifierName(base) === walked) found = true;
    }
  });
  return found;
}

/** The name a function calls itself by: a declaration's, or the variable a function expression is bound to. */
function ownName(ancestors: readonly AstNode[]): string | null {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const at = ancestors[index];
    if (at === undefined) continue;
    if (at.type === 'FunctionDeclaration') return identifierName(child(at, 'id'));
    if (at.type === 'ArrowFunctionExpression' || at.type === 'FunctionExpression') {
      const named = identifierName(child(at, 'id'));
      if (named !== null) return named;
      const parent = ancestors[index - 1];
      return parent?.type === 'VariableDeclarator'
        ? identifierName(child(parent, 'id'))
        : null;
    }
  }
  return null;
}

/** `const { cause: next } = current` read as `current=next`, and `{ cause }` as `current=cause`. */
function destructuredCauses(program: AstNode): Set<string> {
  const pairs = new Set<string>();
  walk(program, (node) => {
    if (node.type !== 'VariableDeclarator') return;
    const pattern = child(node, 'id');
    const from = identifierName(child(node, 'init'));
    if (pattern?.type !== 'ObjectPattern' || from === null) return;
    for (const property of children(pattern, 'properties')) {
      if (identifierName(child(property, 'key')) !== 'cause') continue;
      const bound = identifierName(child(property, 'value'));
      if (bound !== null) pairs.add(`${from}=${bound}`);
    }
  });
  return pairs;
}

/**
 * A walk of a failure's causes written by hand: a variable assigned its own `cause` (directly or
 * through a destructured `cause`), or a function, declared or bound to a variable, that calls
 * itself with a `cause`.
 */
export function walksCausesByHand(program: AstNode): AstNode[] {
  const destructured = destructuredCauses(program);
  return collect(program, (node, ancestors) => {
    if (node.type === 'AssignmentExpression') {
      const walked = identifierName(child(node, 'left'));
      if (walked === null) return false;
      const right = child(node, 'right');
      return (
        readsCauseOf(right, walked) ||
        destructured.has(`${walked}=${identifierName(right) ?? ''}`)
      );
    }
    if (node.type !== 'CallExpression') return false;
    const own = ownName(ancestors);
    return (
      own !== null &&
      calledName(node) === own &&
      children(node, 'arguments').some((argument) => readsCauseOf(argument, null))
    );
  });
}

/** Whether an expression is `createHash('sha256')` or `new Bun.CryptoHasher('sha256')`. */
function startsSha256(node: AstNode): boolean {
  const algorithm = stringValue(argumentOf(node, 0))?.toLowerCase();
  if (algorithm !== 'sha256') return false;
  if (node.type === 'CallExpression') return calledName(node) === 'createHash';
  if (node.type !== 'NewExpression') return false;
  const callee = child(node, 'callee');
  return callee?.type === 'MemberExpression'
    ? identifierName(child(callee, 'property')) === 'CryptoHasher'
    : identifierName(callee) === 'CryptoHasher';
}

/** `createHash('sha256').update(a).update(b).digest('hex')`: the one-shot hex digest of some bytes. */
export function isOneShotSha256Hex(call: AstNode): boolean {
  if (calledName(call) !== 'digest' || stringValue(argumentOf(call, 0)) !== 'hex')
    return false;
  let at: AstNode | null = child(child(call, 'callee') ?? call, 'object');
  while (at !== null && at.type === 'CallExpression' && calledName(at) === 'update') {
    const callee = child(at, 'callee');
    at = callee === null ? null : child(callee, 'object');
  }
  return at !== null && startsSha256(at);
}
