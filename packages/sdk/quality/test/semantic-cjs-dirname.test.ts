import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';
import { evaluateQuality } from '../src/verdict.ts';

const tempRoot = temporaryRoots();

function git(root: string, ...args: string[]): void {
  requireProcessSync(['git', ...args], root);
}

describe('no-cjs-dirname-filename semantic rule', () => {
  test('flags free __dirname and __filename references in ESM sources across all runtime positions', async () => {
    const root = await tempRoot('devkit-cjs-dirname-neg-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'fixture-app', type: 'module' }, null, 2),
    );
    const tsFile = path.join(root, 'src/skills.ts');
    const mjsFile = path.join(root, 'src/loader.mjs');
    const jsFile = path.join(root, 'src/worker.js');
    const edgeFile = path.join(root, 'src/edges.ts');
    const tsFormsFile = path.join(root, 'src/ts-forms.ts');
    const exportAssignFile = path.join(root, 'src/export-assign.ts');
    await mkdir(path.dirname(tsFile), { recursive: true });

    await writeFile(
      tsFile,
      [
        "import path from 'node:path';",
        "export const skillPath = path.join(__dirname, 'guide.md');",
        'export const currentFile = __filename;',
        '',
      ].join('\n'),
    );
    await writeFile(
      mjsFile,
      `export const dir = \`\${'__dirname'.replace('__dirname', '__dirname')}\`;\n`.replace(
        "'__dirname'.replace('__dirname', '__dirname')",
        '__dirname',
      ),
    );
    await writeFile(jsFile, 'export const hasDir = typeof __dirname;\n');
    await writeFile(
      edgeFile,
      [
        'export const shorthand = { __dirname };',
        'export const computed = ({} as Record<string, unknown>)[__filename];',
        'export function withDefault({ dir = __dirname }: { dir?: string } = {}) {',
        '  return dir;',
        '}',
        'export const cast = __dirname as string;',
        'export { __dirname };',
        '',
      ].join('\n'),
    );
    await writeFile(
      tsFormsFile,
      [
        'declare const __dirname: string;',
        "import type { __filename } from './types';",
        'export const ambientLeak = __dirname;',
        'export const typeImportLeak = __filename;',
        'export function loopLeak(obj: Record<string, string>) {',
        '  for (obj[__dirname] in obj) {}',
        '}',
        'export namespace Paths {',
        '  export const root = __dirname;',
        '}',
        'export enum DirEnum {',
        '  Root = __dirname,',
        '}',
        'export function defaultParamShadowLeak(dir = __dirname) {',
        "  const __dirname = '/inner';",
        '  return dir + __dirname;',
        '}',
        '',
      ].join('\n'),
    );
    await writeFile(exportAssignFile, 'export = __dirname;\n');

    const findings = findSemanticFindings(
      [tsFile, mjsFile, jsFile, edgeFile, tsFormsFile, exportAssignFile],
      { root },
    ).filter((finding) => finding.rule === 'no-cjs-dirname-filename');

    expect(
      findings.map((finding) => ({
        file: path.relative(root, finding.file),
        line: finding.line,
      })),
    ).toEqual([
      { file: 'src/skills.ts', line: 2 },
      { file: 'src/skills.ts', line: 3 },
      { file: 'src/loader.mjs', line: 1 },
      { file: 'src/worker.js', line: 1 },
      { file: 'src/edges.ts', line: 1 },
      { file: 'src/edges.ts', line: 2 },
      { file: 'src/edges.ts', line: 3 },
      { file: 'src/edges.ts', line: 6 },
      { file: 'src/edges.ts', line: 7 },
      { file: 'src/ts-forms.ts', line: 3 },
      { file: 'src/ts-forms.ts', line: 4 },
      { file: 'src/ts-forms.ts', line: 6 },
      { file: 'src/ts-forms.ts', line: 9 },
      { file: 'src/ts-forms.ts', line: 12 },
      { file: 'src/ts-forms.ts', line: 14 },
      { file: 'src/export-assign.ts', line: 1 },
    ]);
    expect(findings[0]?.detail).toContain('import.meta.dir');
    expect(findings[0]?.detail).toContain("import ... with { type: 'text' }");

    // Works identically when cli-scan invokes findSemanticFindings without `root`.
    const withoutRoot = findSemanticFindings([tsFile]).filter(
      (finding) => finding.rule === 'no-cjs-dirname-filename',
    );
    expect(withoutRoot.map((finding) => finding.line)).toEqual([2, 3]);
  });

  test('checks TypeScript sources even when package.json omits type, and skips CJS, declarations, tests, shadowed bindings and non-reference slots', async () => {
    const root = await tempRoot('devkit-cjs-dirname-pos-');
    // Root package without `"type"` field
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'workspace-root' }, null, 2),
    );
    const tsNoType = path.join(root, 'src/untyped-pkg.ts');
    const jsNoType = path.join(root, 'metro.config.js');
    const cjsFile = path.join(root, 'src/legacy.cjs');
    const ctsFile = path.join(root, 'src/legacy.cts');
    const dtsFile = path.join(root, 'src/types.d.ts');
    const testFile = path.join(root, 'src/loader.test.ts');
    const testDirFile = path.join(root, 'test/helper.ts');
    const safeFile = path.join(root, 'src/safe.ts');
    const cjsPkgDir = path.join(root, 'packages/cjs-pkg');
    const cjsPkgTs = path.join(cjsPkgDir, 'src/index.ts');
    const publicUmd = path.join(root, 'packages/web/public/vendor/decoder.js');

    await mkdir(path.dirname(tsNoType), { recursive: true });
    await mkdir(path.dirname(testDirFile), { recursive: true });
    await mkdir(path.dirname(cjsPkgTs), { recursive: true });
    await mkdir(path.dirname(publicUmd), { recursive: true });

    await writeFile(
      path.join(cjsPkgDir, 'package.json'),
      JSON.stringify({ name: 'cjs-pkg', type: 'commonjs' }),
    );
    await writeFile(
      path.join(root, 'packages/web/package.json'),
      JSON.stringify({ name: 'web', type: 'module' }),
    );

    await writeFile(tsNoType, 'export const leaked = __dirname;\n');
    await writeFile(jsNoType, 'module.exports = { projectRoot: __dirname };\n');
    await writeFile(cjsFile, 'module.exports = __dirname;\n');
    await writeFile(ctsFile, 'export const root = __dirname;\n');
    await writeFile(dtsFile, 'declare const __dirname: string;\n');
    await writeFile(testFile, 'export const fixtureDir = __dirname;\n');
    await writeFile(testDirFile, 'export const fixtureDir = __filename;\n');
    await writeFile(cjsPkgTs, 'export const okInCjs = __dirname;\n');
    await writeFile(
      publicUmd,
      'var x = typeof __filename !== "undefined" ? __filename : __dirname;\n',
    );
    await writeFile(
      safeFile,
      [
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        'export const good = path.join(import.meta.dir, "guide.md");',
        'export const propRead = (globalThis as Record<string, unknown>).__dirname;',
        'export const objKey = { __dirname: "literal-key", __filename: 1 };',
        'export const templateText = "$" + "{__dirname}/server";',
        'export type DirType = typeof __dirname;',
        "export { __dirname } from './reexported-stub';",
        'export function shimmed() {',
        '  const __filename = fileURLToPath(import.meta.url);',
        '  const __dirname = path.dirname(__filename);',
        '  return path.join(__dirname, __filename);',
        '}',
        'export function hoistedVar() {',
        '  const value = __dirname;',
        '  var __dirname = "/runtime";',
        '  return value;',
        '}',
        'export function paramShadow(__dirname: string, __filename: string) {',
        '  return __dirname + ":" + __filename;',
        '}',
        'export function catchShadow() {',
        '  try {',
        '    throw new Error("x");',
        '  } catch (__dirname) {',
        '    return __dirname;',
        '  }',
        '}',
        '',
      ].join('\n'),
    );

    const findings = findSemanticFindings(
      [
        tsNoType,
        jsNoType,
        cjsFile,
        ctsFile,
        dtsFile,
        testFile,
        testDirFile,
        cjsPkgTs,
        publicUmd,
        safeFile,
      ],
      { root },
    ).filter((finding) => finding.rule === 'no-cjs-dirname-filename');

    expect(
      findings.map((finding) => ({
        file: path.relative(root, finding.file),
        line: finding.line,
      })),
    ).toEqual([{ file: 'src/untyped-pkg.ts', line: 1 }]);
  });

  test('honors attached // cjs-dirname: exemptions and refuses idle exemptions', async () => {
    const root = await tempRoot('devkit-cjs-dirname-exempt-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'exempt-app', type: 'module' }),
    );
    const exemptFile = path.join(root, 'src/exempt.ts');
    const idleFile = path.join(root, 'src/idle.ts');
    await mkdir(path.dirname(exemptFile), { recursive: true });

    await writeFile(
      exemptFile,
      [
        '// cjs-dirname: legacy node loader executed unbundled',
        'export const legacyDir =',
        '  __dirname;',
        'export const inlineFile = __filename; // cjs-dirname: intentional unbundled entry',
        '',
      ].join('\n'),
    );
    await writeFile(
      idleFile,
      [
        '// cjs-dirname: leftover comment after migration to import.meta.dir',
        'export const cleanDir = import.meta.dir;',
        '',
      ].join('\n'),
    );

    const findings = findSemanticFindings([exemptFile, idleFile], { root }).filter(
      (finding) => finding.rule === 'no-cjs-dirname-filename',
    );

    expect(findings).toHaveLength(1);
    expect(path.relative(root, findings[0]?.file ?? '')).toBe('src/idle.ts');
    expect(findings[0]?.line).toBe(1);
    expect(findings[0]?.detail).toContain('excuses no __dirname/__filename reference');
  });

  test('blocks via evaluateQuality when ESM source uses __dirname and passes once replaced', async () => {
    const root = await tempRoot('devkit-cjs-dirname-verdict-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'verdict-app', type: 'module' }, null, 2),
    );
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: { repositoryId: 'example/verdict-app' },
          rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
        },
        null,
        2,
      ),
    );
    const sourceFile = path.join(root, 'src/index.ts');
    await writeFile(sourceFile, 'export const dir = __dirname;\n');
    git(root, 'init', '-q');

    const bad = await evaluateQuality({ root });
    expect(bad.blockingFindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: 'no-cjs-dirname-filename',
          file: 'src/index.ts',
          line: 1,
        }),
      ]),
    );

    await writeFile(sourceFile, 'export const dir = import.meta.dir;\n');
    const good = await evaluateQuality({ root });
    expect(
      good.blockingFindings.filter((f) => f.rule === 'no-cjs-dirname-filename'),
    ).toEqual([]);
  });
});
