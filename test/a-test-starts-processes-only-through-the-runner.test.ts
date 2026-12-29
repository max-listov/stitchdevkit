import { describe, expect, test } from 'bun:test';
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isPropertyAccessExpression,
  isStringLiteral,
  isTypeQueryNode,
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
 * A process a test starts is the test's to account for. A command the test only runs to its end
 * goes through `runProcess`, `requireProcess` or their synchronous forms; a process the test
 * observes while it runs (a service, a holder of a lock, a process it signals) goes through
 * `spawnUnderTest`, which gives it a group of its own and stops that group when the test ends
 * (`test/fixtures/run-process.ts`). The raw `Bun.spawn` is the helper's own business and nobody
 * else's: a test that calls it has a deadline nobody set, an output nobody capped and a process
 * nobody stops.
 *
 * The guard reads the syntax tree of every test and fixture. A call of `Bun.spawn` or
 * `Bun.spawnSync`, a reference to either as a value, a `typeof Bun.spawn` type, and any way to
 * reach `node:child_process` (an import, a re-export, a `require` or a dynamic `import()`:
 * `spawn`, `spawnSync`, `exec*`, `fork` all live there) outside the helper's file are findings.
 * The user and group a command runs as, a pipe the test leaves unread and a group of its own
 * are options of the helpers, not reasons for a second way to start a process. The text of a
 * program the test writes out and then runs is a string, not a call of this test, so it is not
 * a finding.
 */

const RUNNER_FILE = 'test/fixtures/run-process.ts';
const THIS_FILE = 'test/a-test-starts-processes-only-through-the-runner.test.ts';
const RAW_STARTS: readonly string[] = ['Bun.spawn', 'Bun.spawnSync'];
const CHILD_PROCESS_MODULES: readonly string[] = ['node:child_process', 'child_process'];

const isTestFile = (relative: string) =>
  /^(?:test|packages\/[^/]+\/(?:(?:release|quality)\/)?test)\//u.test(relative) &&
  !relative.includes('/node_modules/') &&
  relative !== THIS_FILE;

const lineOf = (sourceFile: SourceFile, position: number): number =>
  sourceFile.text.slice(0, position).split('\n').length;

function inspectRawStarts(file: string, sourceFile: SourceFile): Finding[] {
  if (file === RUNNER_FILE) return [];
  const findings: Finding[] = [];
  const found = (node: Node, what: string) =>
    findings.push({
      file,
      line: lineOf(sourceFile, node.getStart(sourceFile)),
      reason: `${what} outside ${RUNNER_FILE}: run to the end with \`runProcess\`/\`requireProcess\` (or their sync forms), observe with \`spawnUnderTest\``,
    });
  const moduleReached = (node: Node, specifier: string, how: string) => {
    if (CHILD_PROCESS_MODULES.includes(specifier)) found(node, `${how} of ${specifier}`);
  };
  const visit = (node: Node): undefined => {
    if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier))
      moduleReached(node, node.moduleSpecifier.text, 'import');
    else if (
      isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      isStringLiteral(node.moduleSpecifier)
    )
      moduleReached(node, node.moduleSpecifier.text, 're-export');
    else if (isCallExpression(node)) {
      const argument = node.arguments[0];
      const callee = node.expression.getText(sourceFile);
      if (argument !== undefined && isStringLiteral(argument)) {
        if (callee === 'require') moduleReached(node, argument.text, 'require');
        else if (callee === 'import')
          moduleReached(node, argument.text, 'dynamic import');
      }
    }
    if (isPropertyAccessExpression(node)) {
      const text = node.getText(sourceFile);
      if (RAW_STARTS.includes(text))
        found(node, isCallExpression(node.parent) ? `${text} call` : `${text} reference`);
    } else if (isTypeQueryNode(node)) {
      const text = node.exprName.getText(sourceFile);
      if (RAW_STARTS.includes(text)) found(node, `typeof ${text}`);
    }
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const RAW_STARTING: Detector = {
  mentions: /\bBun\b|child_process/u,
  inspect: inspectRawStarts,
};

const scanSource = async (source: string, file?: string) =>
  scanFixture(await temp('raw-spawn-guard-'), source, RAW_STARTING, file);

describe('a test starts a process only through the runner', () => {
  test('no test or fixture starts a process outside the runner file', async () => {
    const { findings, scanned } = await scanRepository(isTestFile, RAW_STARTING);
    /* A guard that scanned nothing passes everything. */
    expect(scanned.size).toBeGreaterThan(500);
    expect(scanned.has(RUNNER_FILE)).toBe(true);
    for (const prefix of ['packages/sdk', 'packages/sdk/release', 'packages/sdk/quality'])
      expect([...scanned].some((file) => file.startsWith(`${prefix}/test/`))).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('positive control: a call, a synchronous call, a value and a type are found with their lines', async () => {
    const findings = await scanSource(
      [
        "export const a = Bun.spawn(['true']);",
        "export const b = Bun.spawnSync(['true']);",
        'export const c = Bun.spawn;',
        'export let d: ReturnType<typeof Bun.spawn> | null = null;',
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([1, 2, 3, 4]);
    expect(findings.map((entry) => entry.reason).join('\n')).toContain('Bun.spawn call');
  });

  test('positive control: every way to reach node:child_process is found with its line', async () => {
    const findings = await scanSource(
      [
        "import { spawn } from 'node:child_process';",
        "import { execFileSync } from 'child_process';",
        "export { fork } from 'node:child_process';",
        "export const a = require('node:child_process');",
        "export const b = await import('node:child_process');",
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([1, 2, 3, 4, 5]);
    expect(findings.map((entry) => entry.reason).join('\n')).toContain(
      'import of node:child_process',
    );
  });

  test('negative control: the helpers, program text and a comment are not findings', async () => {
    const findings = await scanSource(
      [
        'declare function spawnUnderTest(argv: string[]): unknown;',
        'declare function runProcess(argv: [string], cwd: string): unknown;',
        "export const a = spawnUnderTest(['sleep', '60']);",
        "export const b = runProcess(['true'], '/');",
        "export const program = `const child = Bun.spawn(['sleep', '60']);`;",
        "// the old spelling was Bun.spawn(['true'])",
        "export const modules = ['node:child_process', 'node:fs'];",
        "import { readFile } from 'node:fs/promises';",
        "export const c = require('node:path');",
        "export const d = await import('node:os');",
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('the runner file is the one place the raw start may be spelled', async () => {
    const source = [
      "import { spawn } from 'node:child_process';",
      "export const a = Bun.spawn(['true']);",
      "export const b = Bun.spawnSync(['true']);",
    ].join('\n');
    expect(await scanSource(source, RUNNER_FILE)).toEqual([]);
    expect(await scanSource(source, 'test/other.ts')).toHaveLength(3);
  });
});
