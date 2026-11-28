import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectTypeScriptCoverage } from '../src/typescript-coverage.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const SOURCE = 'export const value = 1;\n';

async function tree(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('typescript-coverage-');
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), text);
  }
  return root;
}

const config = (value: object) => JSON.stringify(value);

/*
 * The compiler answers which files a config typechecks; these trees each have a known answer, so a
 * check that credited the wrong config, or credited a config the compiler refuses, reads red here.
 */
describe('every TypeScript file under the scan roots is typechecked by a tsconfig.json', () => {
  test('a script with no tsconfig.json anywhere is named, and the same tree with one passes', async () => {
    const root = await tree({ 'scripts/release.ts': SOURCE });
    await typecheckedBy(root, ['scripts/**/*.ts']);
    await rm(path.join(root, 'tsconfig.json'));
    const refused = await inspectTypeScriptCoverage(root, ['scripts']);
    expect(refused.findings).toEqual([
      'scripts/release.ts: no tsconfig.json typechecks this file; include it in the nearest one, with the types of the runtime it runs on (Bun: "types": ["bun"])',
    ]);

    await writeFile(
      path.join(root, 'tsconfig.json'),
      config({
        compilerOptions: { noEmit: true, types: [] },
        include: ['scripts/**/*.ts'],
      }),
    );
    expect(await inspectTypeScriptCoverage(root, ['scripts'])).toEqual({
      files: 1,
      configs: ['tsconfig.json'],
      findings: [],
    });
  });

  test('a config covers what the compiler lists for it — its include, its exclude, and what it imports', async () => {
    const root = await tree({
      'src/index.ts':
        "import { helper } from './lib/helper.ts';\nexport const value = helper;\n",
      'src/lib/helper.ts': 'export const helper = 1;\n',
      'src/excluded.ts': SOURCE,
      'src/loose.ts': SOURCE,
      'src/types.d.ts': 'declare const ambient: number;\n',
    });
    await typecheckedBy(root, ['src/index.ts', 'src/excluded.ts']);
    await writeFile(
      path.join(root, 'tsconfig.json'),
      config({
        compilerOptions: { noEmit: true, types: [], allowImportingTsExtensions: true },
        include: ['src/index.ts', 'src/excluded.ts'],
        exclude: ['src/excluded.ts'],
      }),
    );
    const coverage = await inspectTypeScriptCoverage(root, ['src']);
    expect(coverage.files).toBe(4);
    expect(coverage.findings.map((finding) => finding.split(':')[0])).toEqual([
      'src/excluded.ts',
      'src/loose.ts',
    ]);
  });

  test('a nested tsconfig.json covers its directory, and a solution config is followed to its references', async () => {
    const root = await tree({
      'packages/app/src/main.ts': SOURCE,
      'packages/web/src/page.ts': SOURCE,
      'packages/web/tsconfig.app.json': config({
        compilerOptions: { composite: true, noEmit: true, types: [] },
        include: ['src/**/*.ts'],
      }),
      'packages/web/tsconfig.json': config({
        files: [],
        references: [{ path: './tsconfig.app.json' }],
      }),
    });
    await typecheckedBy(root, ['nothing-here/**/*.ts']);
    await writeFile(
      path.join(root, 'packages/app/tsconfig.json'),
      config({ compilerOptions: { noEmit: true, types: [] }, include: ['src/**/*.ts'] }),
    );
    await rm(path.join(root, 'tsconfig.json'));
    expect(await inspectTypeScriptCoverage(root, ['packages'])).toEqual({
      files: 2,
      configs: [
        'packages/app/tsconfig.json',
        'packages/web/tsconfig.app.json',
        'packages/web/tsconfig.json',
      ],
      findings: [],
    });
  });

  test('a config the compiler refuses credits nothing, though tsc still lists a program for it', async () => {
    const root = await tree({ 'src/index.ts': SOURCE });
    await typecheckedBy(root, ['src/**/*.ts']);
    await writeFile(path.join(root, 'tsconfig.json'), '{ broken');
    const coverage = await inspectTypeScriptCoverage(root, ['src']);
    expect(coverage.findings).toHaveLength(2);
    expect(coverage.findings[0]).toStartWith(
      'tsconfig.json: tsc refuses this config (exit 1): ',
    );
    expect(coverage.findings[1]).toStartWith(
      'src/index.ts: no tsconfig.json typechecks this file',
    );
  });

  test('TypeScript under the roots without the compiler installed is refused; no TypeScript needs none', async () => {
    const root = await tree({
      'src/index.ts': SOURCE,
      'tsconfig.json': config({ include: ['src/**/*.ts'] }),
      'docs/readme.md': '# docs\n',
    });
    const refused = await inspectTypeScriptCoverage(root, ['src']);
    expect(refused.findings).toEqual([
      'TypeScript is not installed in this project (node_modules/.bin/tsc): 1 TypeScript file(s) under src cannot be typechecked; install typescript',
    ]);
    expect(await inspectTypeScriptCoverage(root, ['docs'])).toEqual({
      files: 0,
      configs: [],
      findings: [],
    });
  });
});
