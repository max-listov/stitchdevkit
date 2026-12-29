import { describe, expect, test } from 'bun:test';
import {
  isBlock,
  isCallExpression,
  isCaseClause,
  isDefaultClause,
  isSourceFile,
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
 * A test that sleeps for the time an effect usually takes passes on a fast machine and flakes
 * on a loaded one, and on the loaded one it is red for a reason that has nothing to do with the
 * code. A test waits for the fact it needs: `until(() => Bun.file(ready).exists())`
 * (`test/fixtures/until.ts`), an event, `child.exited`. The clock is the subject of only a few
 * tests: a window in which nothing may happen, a bound that turns a hang into a red test, a
 * handler that has to answer later than its caller waits, a paced writer.
 *
 * Such a site says what time it stands for, in a comment on its line, on the line above, or in
 * the comment block directly above its statement:
 *
 *     // sleeps: a quiet window: the delivery count must not change within it.
 *     await Bun.sleep(70);
 *
 * The guard reads the syntax tree of every test and fixture, finds the calls that wait for a
 * duration (`Bun.sleep`, `Bun.sleepSync`, `setTimeout`) and refuses one with no such comment.
 * A comment that excuses nothing is refused as well, so a marker cannot outlive the sleep it
 * explained, and one that sits inside a string (a program the test writes out) is not a
 * marker for anything the test runs.
 *
 * A second polling loop is the other half of the same defect: the loop is written once, in
 * `test/fixtures/until.ts`, and the marker on its single sleep is the only one a poll needs.
 */

const MARKER = /(?:\/\/|\/\*|\*)[^\n]*\bsleeps:\s*(\S+(?:\s+\S+){2,})/u;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/u;
const WAITING_CALLS: readonly string[] = ['Bun.sleep', 'Bun.sleepSync', 'setTimeout'];

const THIS_FILE = 'test/a-test-waits-for-a-fact-not-a-clock.test.ts';

/** Every test and fixture except this file, whose samples are the very shapes it refuses. */
const isTestFile = (relative: string) =>
  /^(?:test|packages\/[^/]+\/(?:(?:release|quality)\/)?test)\//u.test(relative) &&
  !relative.includes('/node_modules/') &&
  relative !== THIS_FILE;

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

/** The line of the marker that excuses a call, or `null` when none does. */
function markerFor(
  sourceFile: SourceFile,
  callLine: number,
  statement: Node,
): number | null {
  const lines = sourceFile.text.split('\n');
  const marked = (line: number) => MARKER.test(lines[line - 1] ?? '');
  if (marked(callLine)) return callLine;
  if (marked(callLine - 1)) return callLine - 1;
  let line = lineOf(sourceFile, statement.getStart(sourceFile)) - 1;
  while (line >= 1 && COMMENT_LINE.test(lines[line - 1] ?? '')) {
    if (marked(line)) return line;
    line -= 1;
  }
  return null;
}

/** The waiting calls of one file that no `sleeps:` comment excuses, and the comments that excuse nothing. */
function inspectWaits(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const used = new Set<number>();
  const visit = (node: Node): undefined => {
    if (
      isCallExpression(node) &&
      WAITING_CALLS.includes(node.expression.getText(sourceFile))
    ) {
      const line = lineOf(sourceFile, node.getStart(sourceFile));
      const marker = markerFor(sourceFile, line, enclosingStatement(node));
      if (marker === null)
        findings.push({
          file,
          line,
          reason: `${node.expression.getText(sourceFile)} waits for a duration without a \`sleeps:\` comment; wait for the fact with \`until\`, or say what the time stands for`,
        });
      else used.add(marker);
    }
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  sourceFile.text.split('\n').forEach((text, index) => {
    if (COMMENT_LINE.test(text) && MARKER.test(text) && !used.has(index + 1))
      findings.push({
        file,
        line: index + 1,
        reason: 'a `sleeps:` comment that excuses no waiting call',
      });
  });
  return findings;
}

const WAITS: Detector = {
  mentions: /Bun\.sleep|setTimeout|sleeps:/u,
  inspect: inspectWaits,
};

const scanFixtureSource = async (source: string) =>
  scanFixture(await temp('waits-guard-'), source, WAITS);

describe('a test waits for a fact, or says what the clock is for', () => {
  test('no test or fixture waits for a duration without saying what it stands for', async () => {
    const { findings, scanned } = await scanRepository(isTestFile, WAITS);
    /* The scan must read every domain's tests: a guard that scanned nothing passes everything. */
    expect(scanned.size).toBeGreaterThan(500);
    for (const prefix of ['packages/sdk', 'packages/sdk/release', 'packages/sdk/quality'])
      expect([...scanned].some((file) => file.startsWith(`${prefix}/test/`))).toBe(true);
    expect([...scanned].some((file) => file.startsWith('test/'))).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('the polling loop is written once', async () => {
    const polling = await Bun.file(`${import.meta.dir}/fixtures/until.ts`).text();
    expect(polling).toContain('export async function until(');
    expect(polling).toContain('export async function untilRead<');
    expect(polling.match(/Bun\.sleep\(/g)).toHaveLength(1);
  });

  test('positive control: every waiting call is found, with its line', async () => {
    const findings = await scanFixtureSource(
      [
        'declare const Bun: { sleep(ms: number): Promise<void>; sleepSync(ms: number): void };',
        'export async function a() {',
        '  await Bun.sleep(10);',
        '  Bun.sleepSync(10);',
        '  await new Promise((resolve) => setTimeout(resolve, 10));',
        '  for (let i = 0; i < 3 && !(await ready()); i++) await Bun.sleep(5);',
        '}',
        'declare function ready(): Promise<boolean>;',
        '// sleeps: nothing that explains anything',
        'export const stray = 1;',
        '// sleeps:',
        'export const short = 1;',
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line).sort((a, b) => a - b)).toEqual([
      3, 4, 5, 6, 9,
    ]);
  });

  test('negative control: a stated, a polled or a different wait is not a finding', async () => {
    const findings = await scanFixtureSource(
      [
        'declare const Bun: { sleep(ms: number): Promise<void> };',
        'declare function until(predicate: () => Promise<boolean>): Promise<void>;',
        'declare function ready(): Promise<boolean>;',
        'export async function a() {',
        '  await until(ready);',
        '  // sleeps: a quiet window: nothing may be delivered within it.',
        '  await Bun.sleep(70);',
        '  await Bun.sleep(5); // sleeps: paces the writer the sampler reads between writes',
        '  // sleeps: the bound of a race that fails the test when the child never exits.',
        '  const outcome = await Promise.race([',
        "    ready().then(() => 'done'),",
        "    Bun.sleep(1_000).then(() => 'hung'),",
        '  ]);',
        '  return outcome;',
        '}',
        'export async function b() {',
        '  /*',
        '   * Several lines about the wait below.',
        '   * sleeps: a handler that answers later than its caller is willing to wait.',
        '   */',
        '  await Bun.sleep(10);',
        '  const text = "Bun.sleep(10) in a string is not a call";',
        '  return text;',
        '}',
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('a marker inside a string is not a marker', async () => {
    const findings = await scanFixtureSource(
      [
        'declare const Bun: { sleep(ms: number): Promise<void> };',
        'export async function a() {',
        '  const program = `',
        '    // sleeps: a program the test writes out and runs elsewhere',
        '    await Bun.sleep(10);',
        '  `;',
        '  await Bun.sleep(10);',
        '  return program;',
        '}',
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line).sort((a, b) => a - b)).toEqual([4, 7]);
  });
});
