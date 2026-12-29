import { describe, expect, test } from 'bun:test';
import {
  isArrowFunction,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isIfStatement,
  isImportDeclaration,
  isImportSpecifier,
  isNamedImports,
  isPropertyAccessExpression,
  isSourceFile,
  isStringLiteral,
  type Node,
  type SourceFile,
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
 * A path a run cannot take (it needs Linux, root, systemd, a command on PATH) is declared with
 * `testRequiring` (`test/fixtures/native-required.ts`): skipped on an ordinary host, red under
 * `DEVKIT_REQUIRE_NATIVE=1`, naming what the host lacks. Any other way to leave a test unrun — a
 * conditional modifier of `bun:test` (`skipIf`, `runIf`, `if`, `todoIf`), a bare `skip`, `todo` or
 * `only`, a test defined under an `if`, a ternary or a short circuit — skips silently in the lane
 * that demanded it, so the native lane would read green for a proof it never ran.
 *
 * The guard reads the syntax tree of every test and fixture: the names imported from `bun:test`
 * (renamed ones included), every member chain on those names, and every definition by those names
 * that sits under a condition. `native-required.ts` is the one place that may skip, and it does so
 * only for a host it names.
 */

const FORBIDDEN_MEMBERS: readonly string[] = [
  'skip',
  'skipIf',
  'runIf',
  'if',
  'todo',
  'todoIf',
  'only',
];
const DEFINERS: readonly string[] = ['test', 'it', 'describe'];

const THIS_FILE = 'test/a-test-is-skipped-only-for-what-the-host-lacks.test.ts';
const THE_ONE_THAT_SKIPS = 'test/fixtures/native-required.ts';

const isTestFile = (relative: string) =>
  /^(?:test|packages\/[^/]+\/(?:(?:release|quality)\/)?test)\//u.test(relative) &&
  !relative.includes('/node_modules/') &&
  relative !== THIS_FILE &&
  relative !== THE_ONE_THAT_SKIPS;

const lineOf = (sourceFile: SourceFile, node: Node): number =>
  sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length;

/** The local names this file gives `test`, `it` and `describe` of `bun:test`. */
function definerNames(sourceFile: SourceFile): Set<string> {
  const names = new Set<string>();
  sourceFile.forEachChild((statement) => {
    if (
      !isImportDeclaration(statement) ||
      !isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== 'bun:test'
    )
      return undefined;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !isNamedImports(bindings)) return undefined;
    for (const element of bindings.elements) {
      if (!isImportSpecifier(element)) continue;
      const imported = (element.propertyName ?? element.name).getText(sourceFile);
      if (DEFINERS.includes(imported)) names.add(element.name.getText(sourceFile));
    }
    return undefined;
  });
  return names;
}

/** The names of a member chain, root first: `test.concurrent.skipIf` → test, concurrent, skipIf. */
function chainOf(node: Node, sourceFile: SourceFile): string[] | null {
  if (isIdentifier(node)) return [node.getText(sourceFile)];
  if (!isPropertyAccessExpression(node)) return null;
  const head = chainOf(node.expression, sourceFile);
  return head === null ? null : [...head, node.name.getText(sourceFile)];
}

/** Whether the node sits under a condition before the function or file that holds it. */
function underCondition(node: Node, sourceFile: SourceFile): boolean {
  let current = node;
  while (!isSourceFile(current.parent)) {
    const parent = current.parent;
    if (
      isArrowFunction(parent) ||
      isFunctionExpression(parent) ||
      isFunctionDeclaration(parent)
    )
      return false;
    if (isIfStatement(parent) || isConditionalExpression(parent)) return true;
    if (
      isBinaryExpression(parent) &&
      ['&&', '||', '??'].includes(parent.operatorToken.getText(sourceFile))
    )
      return true;
    current = parent;
  }
  return false;
}

function inspectSkips(file: string, sourceFile: SourceFile): Finding[] {
  const names = definerNames(sourceFile);
  if (names.size === 0) return [];
  const findings: Finding[] = [];
  const visit = (node: Node): undefined => {
    if (isPropertyAccessExpression(node) && !isPropertyAccessExpression(node.parent)) {
      const chain = chainOf(node, sourceFile);
      const forbidden = chain?.slice(1).find((name) => FORBIDDEN_MEMBERS.includes(name));
      if (chain && names.has(chain[0] ?? '') && forbidden !== undefined)
        findings.push({
          file,
          line: lineOf(sourceFile, node),
          reason: `\`${chain.join('.')}\` leaves a test unrun without naming what the host lacks; declare it with \`testRequiring\``,
        });
    }
    if (
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      names.has(node.expression.getText(sourceFile)) &&
      underCondition(node, sourceFile)
    )
      findings.push({
        file,
        line: lineOf(sourceFile, node),
        reason: `\`${node.expression.getText(sourceFile)}\` is defined under a condition, so a lane without it never sees the test; declare it with \`testRequiring\``,
      });
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const SKIPS: Detector = {
  mentions: /bun:test/u,
  inspect: inspectSkips,
};

const scanFixtureSource = async (source: string, file?: string) =>
  scanFixture(await temp('skips-guard-'), source, SKIPS, file);

describe('a test is left unrun only for what the host lacks', () => {
  test('no test or fixture skips, or defines a test under a condition, outside testRequiring', async () => {
    const { findings, scanned } = await scanRepository(isTestFile, SKIPS);
    /* The scan must read every domain's tests: a guard that scanned nothing passes everything. */
    expect(scanned.size).toBeGreaterThan(500);
    for (const prefix of ['packages/sdk', 'packages/sdk/release', 'packages/sdk/quality'])
      expect([...scanned].some((file) => file.startsWith(`${prefix}/test/`))).toBe(true);
    expect([...scanned].some((file) => file.startsWith('test/'))).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('the one place that skips does so once, for a host it names', async () => {
    const helper = await Bun.file(
      `${import.meta.dir}/fixtures/native-required.ts`,
    ).text();
    expect(helper.match(/test\.skip\b/g)).toHaveLength(1);
    expect(helper).toContain('export function testRequiring(missing: string | null)');
  });

  test('positive control: every way to leave a test unrun is found, with its line', async () => {
    const findings = await scanFixtureSource(
      [
        "import { describe, it, test as t } from 'bun:test';",
        'declare const linux: boolean;',
        'const f = () => {};',
        "t.skipIf(linux)('a', f);",
        "it.runIf(linux)('b', f);",
        "describe.if(linux)('c', f);",
        "t.concurrent.skipIf(linux)('d', f);",
        'const pick = linux ? t : t.skip;',
        "t.only('e', f);",
        "if (linux) t('f', f);",
        "linux && it('g', f);",
        "pick('h', f);",
      ].join('\n'),
    );
    expect(
      [...new Set(findings.map((entry) => entry.line))].sort((a, b) => a - b),
    ).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test('negative control: a declared requirement, a string, another object or a condition inside a test is not a finding', async () => {
    const findings = await scanFixtureSource(
      [
        "import { expect, test } from 'bun:test';",
        'declare function testRequiring(missing: string | null): typeof test;',
        'declare const linuxTest: typeof test;',
        'declare const foo: { skipIf(value: boolean): void };',
        "testRequiring(null)('a', () => {});",
        "linuxTest('b', () => {});",
        'foo.skipIf(true);',
        'const program = \'test.skipIf(linux)("x", f)\';',
        "test('c', () => { if (program) expect(program).toBeTruthy(); });",
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('a file that does not import bun:test names nothing, whatever it calls test', async () => {
    const findings = await scanFixtureSource(
      ['declare const test: { skip(name: string): void };', "test.skip('a');"].join('\n'),
    );
    expect(findings).toEqual([]);
  });
});
