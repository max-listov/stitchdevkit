import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import {
  isArrayLiteralExpression,
  isArrowFunction,
  isBlock,
  isCallExpression,
  isCaseClause,
  isCatchClause,
  isDefaultClause,
  isFunctionExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isReturnStatement,
  isSourceFile,
  isStringLiteral,
  isVoidExpression,
  type Node,
  type SourceFile,
  SyntaxKind,
} from 'typescript/ast';
import {
  type Detector,
  type Finding,
  scanFixture,
  scanRepository,
} from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * A failure that is swallowed into a plain value is a decision made on a guess: `null` reads as
 * "nothing there", `[]` as "nothing inside", `false` as "no", `undefined` as "no answer", while
 * the question may simply not have been answered (`EACCES`, `EIO`, a daemon that did not reply).
 * A reader that decides a protected question — a guard, a sweep, a registry write — takes the
 * three-state read (`presenceOf`, `orNullWhenAbsent`) so an unreadable path stops the caller.
 *
 * What remains is the failure that changes no decision and no data: closing a socket that is
 * already gone, removing a scratch file whose absence is what the removal wanted, showing a
 * value in a status line. That one is allowed, and the site says so in a comment that names
 * the failure and why tolerating it is safe:
 *
 *     // tolerates: the reader is already closed when the request ends; nothing is left to cancel.
 *     await reader.cancel().catch(() => undefined);
 *
 * The guard reads the syntax tree of every source file under `packages/<name>/src` and of the
 * repository's scripts, and finds
 * the swallowing forms: `.catch(handler)` and `.then(onValue, handler)` whose handler answers
 * with a default value or nothing, and a `catch` clause that does nothing but return one. A
 * finding is excused only by a `tolerates:` comment on the line of the handler, on the line
 * above it, in the catch block, or in the comment block directly above the enclosing statement.
 */

const MARKER = /(?:\/\/|\/\*|\*)[^\n]*\btolerates:\s*(\S+(?:\s+\S+){2,})/u;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/u;

/* The source the guard reads: every package's `src` and the repository's own scripts, the release transaction included. */
const isSource = (relative: string) =>
  (/^packages\/[^/]+\/(?:(?:release|quality)\/)?src\//u.test(relative) ||
    /^scripts\//u.test(relative)) &&
  !relative.includes('/node_modules/');

/** An answer that stands in for a read that was not answered: a literal "nothing", "none" or "no". */
function isDefaultValue(node: Node): boolean {
  if (isParenthesizedExpression(node)) return isDefaultValue(node.expression);
  if (isVoidExpression(node)) return true;
  if (isPrefixUnaryExpression(node))
    return node.operator === SyntaxKind.MinusToken && isNumericLiteral(node.operand);
  if (isArrayLiteralExpression(node)) return node.elements.length === 0;
  if (isObjectLiteralExpression(node)) return node.properties.length === 0;
  if (isNumericLiteral(node)) return true;
  /* An empty text or the text of an empty value is a default; any other text names an outcome (`'failed'`). */
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
    return /^\s*(?:null|undefined|\{\}|\[\])?\s*$/u.test(node.text);
  if (isIdentifier(node))
    return node.text === 'undefined' || /^EMPTY\w*$/u.test(node.text);
  return [
    SyntaxKind.NullKeyword,
    SyntaxKind.TrueKeyword,
    SyntaxKind.FalseKeyword,
  ].includes(node.kind);
}

/** Whether a body does nothing with the failure but answer with a default or with nothing. */
function swallows(body: Node): boolean {
  if (!isBlock(body)) return isDefaultValue(body);
  const [only, ...rest] = body.statements;
  if (only === undefined) return true;
  if (rest.length > 0 || !isReturnStatement(only)) return false;
  return only.expression === undefined || isDefaultValue(only.expression);
}

function swallowingHandler(node: Node): boolean {
  return (isArrowFunction(node) || isFunctionExpression(node)) && swallows(node.body);
}

const lineOf = (sourceFile: SourceFile, position: number): number =>
  sourceFile.text.slice(0, position).split('\n').length;

/** The statement a node sits in: the unit whose leading comment block explains it. */
function enclosingStatement(node: Node): Node {
  let current = node;
  while (
    !isSourceFile(current.parent) &&
    !isBlock(current.parent) &&
    !isCaseClause(current.parent) &&
    !isDefaultClause(current.parent)
  )
    current = current.parent;
  return current;
}

function hasMarkerAround(
  sourceFile: SourceFile,
  handlerLine: number,
  statement: Node,
  extraLines: readonly number[],
): boolean {
  const lines = sourceFile.text.split('\n');
  const marked = (line: number) => MARKER.test(lines[line - 1] ?? '');
  if (marked(handlerLine) || marked(handlerLine - 1) || extraLines.some(marked))
    return true;
  let line = lineOf(sourceFile, statement.getStart(sourceFile)) - 1;
  while (line >= 1 && COMMENT_LINE.test(lines[line - 1] ?? '')) {
    if (marked(line)) return true;
    line -= 1;
  }
  return false;
}

/** The swallowing sites of one source file that no `tolerates:` comment excuses. */
function inspectSwallowedFailures(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const report = (
    node: Node,
    at: number,
    form: string,
    extraLines: readonly number[] = [],
  ) => {
    const line = lineOf(sourceFile, at);
    if (!hasMarkerAround(sourceFile, line, enclosingStatement(node), extraLines))
      findings.push({
        file,
        line,
        reason: `${form} swallows a failure into a default value without a \`tolerates:\` comment`,
      });
  };
  const visit = (node: Node): undefined => {
    if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.getText(sourceFile);
      const handler = method === 'catch' ? node.arguments[0] : node.arguments[1];
      if (
        (method === 'catch' || method === 'then') &&
        handler !== undefined &&
        swallowingHandler(handler)
      )
        report(node, node.expression.name.getStart(sourceFile), `.${method}(...)`);
    } else if (isCatchClause(node) && swallows(node.block)) {
      const first = lineOf(sourceFile, node.block.getStart(sourceFile));
      const last = lineOf(sourceFile, node.block.end);
      const inside = Array.from(
        { length: last - first + 1 },
        (_, index) => first + index,
      );
      report(node, node.getStart(sourceFile), 'a catch clause', inside);
    }
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const SWALLOWED_FAILURES: Detector = {
  mentions: /\b(?:catch|then)\b/u,
  inspect: inspectSwallowedFailures,
};

const scanFixtureSource = async (source: string) =>
  scanFixture(await temp('swallowed-failure-guard-'), source, SWALLOWED_FAILURES);

describe('a swallowed failure names what it tolerates', () => {
  test('no source swallows a failure into a default value without saying what it tolerates and why', async () => {
    const { findings, scanned } = await scanRepository(isSource, SWALLOWED_FAILURES);
    /* The scan must read every domain: a guard that scanned nothing passes everything. */
    expect(scanned.size).toBeGreaterThan(300);
    for (const prefix of ['packages/sdk', 'packages/sdk/release', 'packages/sdk/quality'])
      expect([...scanned].some((file) => file.startsWith(`${prefix}/src/`))).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('positive control: every swallowing form is found, with its line', async () => {
    const findings = await scanFixtureSource(
      [
        "import { readFile } from 'node:fs/promises';",
        "export const a = readFile('a').catch(() => null);",
        "export const b = readFile('b').catch(() => undefined);",
        "export const c = readFile('c').catch(() => []);",
        "export const d = readFile('d').catch(() => ({}));",
        "export const e = readFile('e').catch(() => false);",
        "export const f = readFile('f').catch(() => '');",
        "export const g = readFile('g').catch(() => {});",
        "export const h = readFile('h').catch(function () { return null; });",
        "export const i = readFile('i').catch((error) => { return; });",
        "export const j = readFile('j').then((text) => text, () => null);",
        'export async function k() {',
        "  try { return await readFile('k'); } catch { return null; }",
        '}',
        'export async function l() {',
        "  try { await readFile('l'); } catch {}",
        '}',
        "export const m = readFile('m').catch(() => -1);",
        '// tolerates: nothing',
        "export const n = readFile('n').catch(() => null);",
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 16, 18, 20,
    ]);
  });

  test('negative control: a failure that is used, rethrown or excused is not a finding', async () => {
    const findings = await scanFixtureSource(
      [
        "import { readFile } from 'node:fs/promises';",
        'declare function log(...values: unknown[]): void;',
        'declare const lease: { release(): Promise<void> };',
        "export const used = readFile('a').catch((error) => log(error));",
        "export const wrapped = readFile('b').catch((cause) => { throw new Error('b', { cause }); });",
        "export const answered = readFile('c').catch((error) => ({ status: 'unavailable', cause: error }));",
        "export const shown = readFile('d').catch((error) => String(error));",
        "export const outcome = readFile('d').catch(() => 'failed');",
        '// tolerates: the lease is already released when the run ends; nothing is left to give back.',
        'export const above = lease.release().catch(() => undefined);',
        'export const same = lease.release().catch(() => undefined); // tolerates: already released, nothing to give back',
        'export const chained = Promise.resolve()',
        '  .then(() => lease.release())',
        '  // tolerates: the previous release finished on its own and has nothing to report',
        '  .catch(() => undefined);',
        'export async function inside() {',
        '  try {',
        "    await readFile('e');",
        '  } catch {',
        '    // tolerates: the cache file is only a speed-up; a missing one is rebuilt on the next run',
        '  }',
        '}',
        'export async function logs() {',
        "  try { await readFile('f'); } catch (error) { log(error); }",
        '}',
        'export async function reports() {',
        "  try { return await readFile('g'); } catch (error) { if (error instanceof Error) return null; throw error; }",
        '}',
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('a comment that only mentions the marker in a string is not an excuse', async () => {
    const findings = await scanFixtureSource(
      [
        "import { readFile } from 'node:fs/promises';",
        "export const text = 'tolerates: a string is not a comment at all';",
        "export const a = readFile('a').catch(() => null);",
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([3]);
  });

  test('the scope is the source of the packages and the scripts, not their tests', () => {
    expect(isSource('packages/sdk/src/doctor.ts')).toBe(true);
    expect(isSource('packages/sdk/release/src/engine/gc.ts')).toBe(true);
    expect(isSource('packages/sdk/release/test/gc.test.ts')).toBe(false);
    expect(isSource(path.join('scripts', 'gates.ts'))).toBe(true);
    expect(isSource('scripts/release-stages.ts')).toBe(true);
    expect(isSource('test/fixtures/run-process.ts')).toBe(false);
  });
});
