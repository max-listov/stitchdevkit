import { describe, expect, test } from 'bun:test';
import {
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  isTemplateHead,
  type Node,
  type SourceFile,
} from 'typescript/ast';
import {
  type Detector,
  type Finding,
  scanFixture,
  scanRepository,
} from './fixtures/syntax-scan.ts';
import { absentPath, temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * "A path that is not there" is a fact about a machine when it is spelled as a top-level
 * directory: where that directory exists and the account cannot read it, the same open answers
 * `EACCES` instead of `ENOENT`, and a test that meant "missing" is red for a reason that is not
 * the code. A test takes its absent path from the root it owns: `absentPath(root, ...)`
 * (`test/fixtures/temp-root.ts`) proves the path is absent when it hands it out.
 *
 * The guard reads the syntax tree of every test and fixture and refuses a string whose text
 * begins with the machine-level directory name below. A comment that quotes the name is not a
 * string, so it is not a finding. The name is assembled from two halves so that this file
 * does not contain it either.
 */

const MACHINE_ABSENT = `/${'non'}${'existent'}`;
const THIS_FILE = 'test/a-test-owns-its-absent-paths.test.ts';

const isTestFile = (relative: string) =>
  /^(?:test|packages\/[^/]+\/(?:(?:release|quality)\/)?test)\//u.test(relative) &&
  !relative.includes('/node_modules/') &&
  relative !== THIS_FILE;

const lineOf = (sourceFile: SourceFile, position: number): number =>
  sourceFile.text.slice(0, position).split('\n').length;

/** The text a string-like node starts with, or `null` for any other node. */
function leadingText(node: Node): string | null {
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (isTemplateHead(node)) return node.text;
  return null;
}

function inspectAbsentPaths(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const visit = (node: Node): undefined => {
    const text = leadingText(node);
    if (text?.startsWith(MACHINE_ABSENT))
      findings.push({
        file,
        line: lineOf(sourceFile, node.getStart(sourceFile)),
        reason:
          'a literal top-level path stands for "absent"; take it from `absentPath(root, ...)` under the test root',
      });
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const ABSENT_PATHS: Detector = {
  mentions: new RegExp(MACHINE_ABSENT),
  inspect: inspectAbsentPaths,
};

const scanFixtureSource = async (source: string) =>
  scanFixture(await temp('absent-guard-'), source, ABSENT_PATHS);

describe('a test owns the paths it calls absent', () => {
  test('no test or fixture spells an absent path as a machine-level literal', async () => {
    const { findings, scanned } = await scanRepository(isTestFile, ABSENT_PATHS);
    /* A guard that scanned nothing passes everything. */
    expect(scanned.size).toBeGreaterThan(500);
    for (const prefix of ['packages/sdk', 'packages/sdk/release', 'packages/sdk/quality'])
      expect([...scanned].some((file) => file.startsWith(`${prefix}/test/`))).toBe(true);
    expect([...scanned].some((file) => file.startsWith('test/'))).toBe(true);
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('positive control: a quoted, a template and a templated literal are found with their lines', async () => {
    const findings = await scanFixtureSource(
      [
        `export const a = '${MACHINE_ABSENT}/updater';`,
        `export const b = "${MACHINE_ABSENT}";`,
        `export const c = \`${MACHINE_ABSENT}/\${a}\`;`,
        `export const d = \`${MACHINE_ABSENT}\`;`,
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([1, 2, 3, 4]);
  });

  test('negative control: a comment, a path from the helper and a longer name are not findings', async () => {
    const findings = await scanFixtureSource(
      [
        `// the old spelling was '${MACHINE_ABSENT}/path', a machine fact`,
        `/* ${MACHINE_ABSENT}/path */`,
        'declare function absentPath(root: string, ...names: string[]): string;',
        "export const a = absentPath('/tmp/root', 'updater');",
        "export const b = '/tmp/x/nothing-here';",
        `export const c = 'under${MACHINE_ABSENT}';`,
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });
});

describe('absentPath', () => {
  test('hands out a path under the root and refuses one that exists', async () => {
    const root = await temp('absent-path-');
    expect(absentPath(root, 'a', 'b')).toBe(`${root}/a/b`);
    expect(() => absentPath(root)).toThrow('exists');
  });
});
