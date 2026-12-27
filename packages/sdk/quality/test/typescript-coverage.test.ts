import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
      typeChecks: [],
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
      typeChecks: [],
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
      typeChecks: [],
      findings: [],
    });
  });

  test('passes --runExternalCode iff effective contentMappers is non-empty across direct, extended, package-exports and diamond configs', async () => {
    /**
     * Stand-in TS 7 compiler: logs each invocation, enforces TS18068 when effective contentMappers
     * needs --runExternalCode, enforces TS5023 when --runExternalCode is passed without mappers,
     * and fails closed on broken mappers or malformed configs even when --runExternalCode is passed.
     */
    async function installContentMapperTsc(
      root: string,
      options: { expectFlag: boolean; brokenMapper?: boolean } = { expectFlag: true },
    ): Promise<string> {
      const logFile = path.join(root, '.tsc-args.log');
      const scriptFile = path.join(root, '.tsc-runner.mjs');
      const binFile = path.join(root, 'node_modules/.bin/tsc');
      await mkdir(path.dirname(binFile), { recursive: true });
      await writeFile(
        scriptFile,
        `import { appendFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const hasFlag = args.includes('--runExternalCode');
const expectFlag = ${JSON.stringify(options.expectFlag)};
const brokenMapper = ${JSON.stringify(options.brokenMapper ?? false)};
if (brokenMapper) {
  console.log("tsconfig.json(1,1): error TS18075: The content mapper package '@missing/mapper' could not be resolved.");
  process.exit(1);
}
if (expectFlag && !hasFlag) {
  console.log("tsconfig.json(1,1): error TS18068: Content mappers require the '--runExternalCode' command line flag to be enabled.");
  process.exit(1);
}
if (!expectFlag && hasFlag) {
  console.log("error TS5023: Unknown compiler option '--runExternalCode'.");
  process.exit(1);
}
console.log(path.resolve(process.cwd(), 'src/index.ts'));
`,
      );
      await writeFile(
        binFile,
        `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`,
      );
      await chmod(binFile, 0o755);
      return logFile;
    }

    const mapper = [{ package: '@example/content-mapper', extensions: ['.astro'] }];

    /* Direct contentMappers in tsconfig.json passes --runExternalCode. */
    const direct = await tree({
      'src/index.ts': SOURCE,
      'tsconfig.json': config({ include: ['src/**/*.ts'], contentMappers: mapper }),
    });
    const directLog = await installContentMapperTsc(direct, { expectFlag: true });
    expect(await inspectTypeScriptCoverage(direct, ['src'])).toEqual({
      files: 1,
      configs: ['tsconfig.json'],
      typeChecks: [],
      findings: [],
    });
    expect(await readFile(directLog, 'utf8')).toContain('--runExternalCode');

    /* Inherited via package.json exports and preserved across multi-extends [with-mapper, strict-only] + diamond. */
    const inherited = await tree({
      'src/index.ts': SOURCE,
      'node_modules/@fixture/mapper-preset/package.json': config({
        name: '@fixture/mapper-preset',
        exports: {
          './astro': './dist/astro.tsconfig.json',
          '.': './index.js',
        },
      }),
      'node_modules/@fixture/mapper-preset/index.js': 'export default {};\n',
      'node_modules/@fixture/mapper-preset/dist/astro.tsconfig.json': config({
        contentMappers: mapper,
      }),
      'configs/tsconfig.json': config({ extends: '@fixture/mapper-preset/astro' }),
      'tsconfig.strict.json': config({ compilerOptions: { strict: true } }),
      'tsconfig.mid-a.json': config({ extends: './configs' }),
      'tsconfig.mid-b.json': config({
        extends: ['./configs', './tsconfig.strict.json'],
      }),
      'tsconfig.json': config({
        extends: ['./tsconfig.mid-a.json', './tsconfig.mid-b.json'],
        include: ['src/**/*.ts'],
      }),
    });
    const inheritedLog = await installContentMapperTsc(inherited, { expectFlag: true });
    expect(await inspectTypeScriptCoverage(inherited, ['src'])).toEqual({
      files: 1,
      configs: ['tsconfig.json'],
      typeChecks: [],
      findings: [],
    });
    expect(await readFile(inheritedLog, 'utf8')).toContain('--runExternalCode');

    /* Child clearing inherited contentMappers with [] omits --runExternalCode (verified against live workspace tsc 7.0.2 too). */
    const cleared = await tree({
      'src/index.ts': SOURCE,
      'tsconfig.base.json': config({ contentMappers: mapper }),
      'tsconfig.clear.json': config({ contentMappers: [] }),
      'tsconfig.json': config({
        extends: ['./tsconfig.base.json', './tsconfig.clear.json'],
        compilerOptions: { noEmit: true, types: [] },
        include: ['src/**/*.ts'],
      }),
    });
    await installContentMapperTsc(cleared, { expectFlag: false });
    expect(await inspectTypeScriptCoverage(cleared, ['src'])).toEqual({
      files: 1,
      configs: ['tsconfig.json'],
      typeChecks: [],
      findings: [],
    });

    /* Non-array contentMappers, empty extends string, and cyclic extends do not crash or pass --runExternalCode. */
    const edge = await tree({
      'src/index.ts': SOURCE,
      'tsconfig.a.json': config({ extends: './tsconfig.b.json' }),
      'tsconfig.b.json': config({ extends: './tsconfig.a.json' }),
      'tsconfig.json': config({
        extends: ['', './tsconfig.a.json', 'fs', '@fixture/missing-pkg'],
        contentMappers: 'invalid',
        include: ['src/**/*.ts'],
      }),
    });
    const edgeLog = await installContentMapperTsc(edge, { expectFlag: false });
    expect((await inspectTypeScriptCoverage(edge, ['src'])).findings).toEqual([]);
    expect(await readFile(edgeLog, 'utf8')).not.toContain('--runExternalCode');

    /* Negative control: broken contentMapper still fails closed even when --runExternalCode is passed. */
    const broken = await tree({
      'src/index.ts': SOURCE,
      'tsconfig.json': config({ include: ['src/**/*.ts'], contentMappers: mapper }),
    });
    await installContentMapperTsc(broken, { expectFlag: true, brokenMapper: true });
    const refused = await inspectTypeScriptCoverage(broken, ['src']);
    expect(refused.findings).toHaveLength(2);
    expect(refused.findings[0]).toContain('TS18075');
    expect(refused.findings[1]).toContain('no tsconfig.json typechecks this file');
  });
});
