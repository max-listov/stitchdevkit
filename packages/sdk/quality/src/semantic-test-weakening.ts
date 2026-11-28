import {
  identifierName,
  lineOf,
  memberName,
  type SemanticNode,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';

/** A file the test runners of the family pick up: `*.test.*`, `*.spec.*` and anything under `__tests__/`. */
export const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)__tests__\//;

const TEST_RECEIVERS = new Set(['test', 'it', 'describe', 'suite']);
const TEST_WEAKENING_METHODS = new Set([
  'skip',
  'todo',
  'only',
  'failing',
  'skipIf',
  'if',
  'runIf',
  'todoIf',
]);
const DIRECT_WEAKENING_CALLS = new Set([
  'xtest',
  'xit',
  'xdescribe',
  'fit',
  'ftest',
  'fdescribe',
]);

export interface LocatedHit {
  label: string;
  line: number;
  snippet: string;
}

/**
 * Walks a chain (supporting `test.skip(...)`, `describe.concurrent.skip(...)`, `test.skipIf(cond)(...)`,
 * `test.each([1]).skip(...)`, `test.skip.each([1])(...)` and tagged-template `test.skip.each\`...\``)
 * and returns `<root>.<method>` when it is rooted at a test receiver and holds a weakening modifier,
 * or the alias name when the chain is a bare `xit`/`fit`-style identifier.
 */
function weakeningOfChain(chain: SemanticNode): { name: string; alias: boolean } | null {
  let cursor: unknown = chain;
  let foundMethod: string | null = null;
  while (semanticNode(cursor)) {
    if (cursor.type === 'Identifier') {
      const name = identifierName(cursor);
      if (name === undefined) return null;
      if (foundMethod === null && DIRECT_WEAKENING_CALLS.has(name))
        return { name, alias: true };
      if (foundMethod !== null && TEST_RECEIVERS.has(name))
        return { name: `${name}.${foundMethod}`, alias: false };
      return null;
    }
    if (cursor.type === 'MemberExpression') {
      const method = memberName(cursor);
      if (method !== undefined && TEST_WEAKENING_METHODS.has(method))
        foundMethod = method;
      cursor = cursor.object;
    } else if (cursor.type === 'CallExpression') {
      cursor = cursor.callee;
    } else if (cursor.type === 'TaggedTemplateExpression') {
      cursor = cursor.tag;
    } else {
      return null;
    }
  }
  return null;
}

/** The child keys that continue the chain of their node rather than starting a new expression. */
function continuesChain(node: SemanticNode, key: string): boolean {
  return (
    (node.type === 'CallExpression' && key === 'callee') ||
    (node.type === 'MemberExpression' && key === 'object') ||
    (node.type === 'TaggedTemplateExpression' && key === 'tag')
  );
}

/**
 * Every place a test file weakens a test: a call through a weakening modifier (`test.skip(...)`,
 * `xit(...)`) and a reference to one that is not called where it stands (`const t = CI ? test.skip : test`),
 * which is how a modifier is chosen at run time. Each chain counts once, at its outermost node.
 */
export function collectTestWeakening(
  program: SemanticNode,
  source: string,
): LocatedHit[] {
  const hits: LocatedHit[] = [];
  function visit(node: SemanticNode, insideChain: boolean): void {
    if (
      !insideChain &&
      (node.type === 'CallExpression' || node.type === 'MemberExpression')
    ) {
      const found = weakeningOfChain(node);
      const isCall = node.type === 'CallExpression';
      if (found !== null && (isCall || !found.alias)) {
        const start = node.start ?? 0;
        hits.push({
          label: isCall ? `call ${found.name}()` : `reference to ${found.name}`,
          line: lineOf(source, start),
          snippet: snippetAt(source, start, node.end ?? start),
        });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (Array.isArray(value)) {
        for (const item of value) if (semanticNode(item)) visit(item, false);
      } else if (semanticNode(value)) {
        visit(value, continuesChain(node, key));
      }
    }
  }
  visit(program, false);
  return hits;
}
