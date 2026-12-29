import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isCallExpression,
  isIfStatement,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isSourceFile,
  type Node,
  type SourceFile,
} from 'typescript/ast';
import { type Finding, scanFixture, scanRepository } from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * A run keeps its library builds (`DEVKIT_LIBRARY_BUILD_CACHE`) and a preparation takes them when
 * nothing says otherwise. An archive that is released, signed or delivered is prepared for real:
 * each entry that produces one passes `libraryCacheRoot: null` itself, so what its environment
 * holds cannot stand in for the preparation. This guard names those entries and the call in each
 * that prepares; a call without the literal null, or an entry whose call is gone, is refused.
 */

interface ReleaseEntry {
  callee: string;
  /** Only the calls the file makes as a program (`if (import.meta.main)`), not its exports'. */
  mainOnly: boolean;
}

const RELEASE_ENTRIES: Readonly<Record<string, readonly ReleaseEntry[]>> = {
  'scripts/publication-guard.ts': [
    { callee: 'stagePublicNpmPackage', mainOnly: true },
    { callee: 'assemblePublicRelease', mainOnly: true },
  ],
  'scripts/pack-release.ts': [{ callee: 'packRelease', mainOnly: true }],
  'scripts/origin-publish.ts': [{ callee: 'packRelease', mainOnly: false }],
  'scripts/release-smoke.ts': [{ callee: 'packRelease', mainOnly: false }],
  'scripts/dev-delivery/pack.ts': [{ callee: 'prepareLibraryPackage', mainOnly: false }],
};

const lineOf = (sourceFile: SourceFile, node: Node): number =>
  sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length;

function insideMain(node: Node, sourceFile: SourceFile): boolean {
  for (let current = node.parent; !isSourceFile(current); current = current.parent)
    if (
      isIfStatement(current) &&
      current.expression.getText(sourceFile) === 'import.meta.main'
    )
      return true;
  return false;
}

/** Whether one of the call's arguments is an object literal that says `libraryCacheRoot: null`. */
function passesNull(node: Node, sourceFile: SourceFile): boolean {
  if (!isCallExpression(node)) return false;
  return node.arguments.some(
    (argument) =>
      isObjectLiteralExpression(argument) &&
      argument.properties.some(
        (property) =>
          isPropertyAssignment(property) &&
          property.name.getText(sourceFile) === 'libraryCacheRoot' &&
          property.initializer.getText(sourceFile) === 'null',
      ),
  );
}

function inspectEntries(entries: readonly ReleaseEntry[]) {
  return (file: string, sourceFile: SourceFile): Finding[] => {
    const findings: Finding[] = [];
    for (const entry of entries) {
      let calls = 0;
      const visit = (node: Node): undefined => {
        if (
          isCallExpression(node) &&
          node.expression.getText(sourceFile) === entry.callee &&
          (!entry.mainOnly || insideMain(node, sourceFile))
        ) {
          calls += 1;
          if (!passesNull(node, sourceFile))
            findings.push({
              file,
              line: lineOf(sourceFile, node),
              reason: `${entry.callee} prepares a released library without \`libraryCacheRoot: null\``,
            });
        }
        node.forEachChild(visit);
        return undefined;
      };
      visit(sourceFile);
      if (calls === 0)
        findings.push({
          file,
          line: 1,
          reason: `${entry.callee} is not called here any more; name the call that prepares this entry's library`,
        });
    }
    return findings;
  };
}

const inspectRelease = (file: string, sourceFile: SourceFile): Finding[] =>
  inspectEntries(RELEASE_ENTRIES[file] ?? [])(file, sourceFile);

describe('a released archive is prepared for real, whatever the environment keeps', () => {
  test('every entry that releases, signs or delivers an archive passes `libraryCacheRoot: null`', async () => {
    const { findings, scanned } = await scanRepository(
      (relative) => relative in RELEASE_ENTRIES,
      { inspect: inspectRelease },
    );
    expect([...scanned].sort()).toEqual(Object.keys(RELEASE_ENTRIES).sort());
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('a call that leaves the cache to the environment, or a call that is gone, is refused', async () => {
    const inspect = inspectEntries([{ callee: 'packRelease', mainOnly: true }]);
    const scan = async (source: string) =>
      (await scanFixture(await temp('release-cache-guard-'), source, { inspect })).map(
        (entry) => entry.reason,
      );
    const declared =
      'declare function packRelease(input: { root: string; libraryCacheRoot?: string | null }): void;\n';
    expect(
      await scan(
        `${declared}if (import.meta.main) packRelease({ root: '.', libraryCacheRoot: null });\n`,
      ),
    ).toEqual([]);
    expect(
      await scan(`${declared}if (import.meta.main) packRelease({ root: '.' });\n`),
    ).toEqual([
      'packRelease prepares a released library without `libraryCacheRoot: null`',
    ]);
    expect(
      await scan(
        `${declared}declare const kept: string;\nif (import.meta.main) packRelease({ root: '.', libraryCacheRoot: kept });\n`,
      ),
    ).toEqual([
      'packRelease prepares a released library without `libraryCacheRoot: null`',
    ]);
    /* A call outside the program's own block is an export's, which its caller decides. */
    expect(
      await scan(`${declared}export const pack = () => packRelease({ root: '.' });\n`),
    ).toEqual([
      "packRelease is not called here any more; name the call that prepares this entry's library",
    ]);
  }, 120_000);

  test('preview packaging of stitchdevkit invokes src/package-cli.ts with --no-cache and clears DEVKIT_LIBRARY_BUILD_CACHE', async () => {
    const repoRoot = path.resolve(import.meta.dir, '..');
    const cliSource = await readFile(
      path.join(repoRoot, 'packages/sdk/src/package-cli.ts'),
      'utf8',
    );
    expect(cliSource).toContain("arguments_.includes('--no-cache')");
    expect(cliSource).toContain('noCache ? { libraryCacheRoot: null } : {}');
    const addSource = await readFile(
      path.join(repoRoot, 'packages/sdk/src/package-preview-add.ts'),
      'utf8',
    );
    expect(addSource).toContain("'--no-cache'");
    expect(addSource).toContain('DEVKIT_LIBRARY_BUILD_CACHE: undefined');
  });
});
