import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const BIOME = path.resolve(devkitPackageRoot, '../..', 'node_modules/.bin/biome');

const CLEAN = 'export const value = 1;\n';

/** A project with a passport that declares its scan roots, Biome and TypeScript installed, and a manifest. */
async function project(source: string): Promise<string> {
  const root = await tempRoot('devkit-quality-check-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(BIOME, path.join(root, 'node_modules/.bin/biome'));
  await typecheckedBy(root, ['src/**/*.ts']);
  await writeFile(path.join(root, 'src/index.ts'), source);
  await writeFile(
    path.join(root, 'package.json'),
    /* `main` publishes src/index.ts, so what it exports is the package's, not an export nobody imports. */
    JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      main: './src/index.ts',
    }),
  );
  await writeFile(
    path.join(root, 'biome.json'),
    JSON.stringify({
      root: true,
      formatter: { enabled: false },
      files: { includes: ['src/**'] },
    }),
  );
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
    }),
  );
  requireProcessSync(['git', 'init', '-q', '-b', 'main'], root);
  return root;
}

async function check(root: string, args: readonly string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(['check', ...args], {
    cwd: root,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('check is the whole judgement of a tree, from the passport', () => {
  test('a clean project passes every step it declares', async () => {
    const run = await check(await project(CLEAN));
    expect(run.err).toBe('');
    expect(run.code).toBe(0);
    expect(run.out).toContain('→ biome');
    expect(run.out).toContain('→ semantic scan');
    expect(run.out).toContain(
      '✅ typescript coverage: 1 file(s) are in 1 tsconfig.json; nothing checks their types: no script of package.json runs tsc',
    );
    expect(run.out).toContain('→ import boundary');
    expect(run.out).toContain('✅ quality');
  });

  test('help and an argument the check does not take start no step of it', async () => {
    const root = await project(CLEAN);
    const help = await check(root, ['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: devkit quality check');
    expect(help.out).not.toContain('→ semantic scan');
    for (const args of [['.'], ['--report', 'old.json'], ['--receipt']]) {
      const refused = await check(root, args);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain(args[0] === '.' ? 'Usage:' : 'are retired');
      expect(refused.out).not.toContain('→ semantic scan');
    }
  });

  test('a Biome error, a blocking finding and an undeclared import are three different refusals', async () => {
    const biome = await check(await project('debugger;\nexport const value = 1;\n'));
    expect(biome.code).toBe(1);
    expect(biome.err).toContain('❌ quality: biome failed');

    const semantic = await check(
      await project(
        'export function f() {\n  try {\n    g();\n  } catch {}\n}\nfunction g() {}\n',
      ),
    );
    expect(semantic.code).toBe(1);
    expect(semantic.err).toContain('❌ quality: semantic scan failed');

    const imports = await check(
      await project(
        "import { x } from 'not-declared-anywhere';\nexport const value = x;\n",
      ),
    );
    expect(imports.code).toBe(1);
    expect(imports.err).toContain('import boundary');
    expect(imports.err).toContain('not-declared-anywhere');
  });

  test('a folder with TypeScript nobody declared is refused by name until it is declared or left out with a reason', async () => {
    const root = await project(CLEAN);
    const write = async (file: string, content: string) => {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    };
    const declare = (scan: unknown) =>
      write(
        '.passport.json',
        JSON.stringify({
          schemaVersion: 1,
          identity: { repositoryId: 'owner/fixture' },
          rules: { noBiomeProfile: 'a fixture', scan },
        }),
      );
    const CONFIG = 'example.config.ts';
    await write(CONFIG, CLEAN);
    await write('.gitignore', 'node_modules\nlocal/\ndist/\n');
    await write('local/ignored.ts', CLEAN);
    await write('dist/built.ts', CLEAN);
    await write('types/only.d.ts', 'export {};\n');
    const quiet = await check(root);
    expect([quiet.code, quiet.err]).toEqual([0, '']);
    expect(quiet.out).toContain(`single files beside them are not read: ${CONFIG}`);

    await write('tools/probe/a.ts', CLEAN);
    await write('tools/b.ts', CLEAN);
    /* The name says nothing where Git answers: this folder is source nobody declared. */
    await write('src-tools/build/c.ts', CLEAN);
    const refused = await check(root);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(
      'tools: 2 TypeScript file(s) outside rules.scan.roots, so no check reads them (tools/b.ts, tools/probe/a.ts)',
    );
    expect(refused.err).toContain('src-tools/build: 1 TypeScript file(s) outside');
    await rm(path.join(root, 'src-tools'), { recursive: true });
    expect(refused.err).toContain('❌ quality: declared source failed');
    expect(refused.err).not.toContain('local');

    const outside = [{ path: 'tools/probe', reason: 'a recorded experiment' }];
    await declare({ roots: ['src'], outside });
    const half = await check(root);
    expect(half.err).toContain('tools/b.ts: 1 TypeScript file(s) outside');
    expect(half.err).not.toContain('tools/probe/a.ts');

    await declare({ roots: ['src'], outside: [{ path: 'tools', reason: 'probes' }] });
    expect((await check(root)).code).toBe(0);

    await declare({ roots: ['src'], outside: [{ path: 'src', reason: 'x' }] });
    expect((await check(root)).err).toContain(
      'src: rules.scan.outside of .passport.json excludes no TypeScript here',
    );
    await declare({ roots: ['src'], outside: [{ path: 'tools', reason: ' ' }] });
    expect((await check(root)).code).toBe(1);
  });

  test('a TypeScript file under the scan roots that no tsconfig.json includes is refused by name', async () => {
    const root = await project(CLEAN);
    await mkdir(path.join(root, 'src/scripts'), { recursive: true });
    await writeFile(path.join(root, 'src/scripts/release.ts'), 'console.log(1);\n');
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, types: [] },
        include: ['src/index.ts'],
      }),
    );
    const refused = await check(root);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(
      'src/scripts/release.ts: no tsconfig.json typechecks this file',
    );
    expect(refused.err).not.toContain('src/index.ts:');
    expect(refused.err).toContain('❌ quality: typescript coverage failed');

    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, types: [] },
        include: ['src/**/*.ts'],
      }),
    );
    const passed = await check(root);
    expect(passed.err).toBe('');
    expect(passed.code).toBe(0);
    expect(passed.out).toContain(
      '✅ typescript coverage: 2 file(s) are in 1 tsconfig.json; nothing checks their types',
    );

    /* A type error passes this step, so it names the command that would find it. */
    const manifest = path.join(root, 'package.json');
    const declared = JSON.parse(await readFile(manifest, 'utf8'));
    await writeFile(
      manifest,
      JSON.stringify({
        ...declared,
        scripts: { build: 'bun build.ts', types: 'rm -rf out && tsc --noEmit' },
      }),
    );
    expect((await check(root)).out).toContain(
      'types are checked by "bun run types", not here',
    );
  });

  test('a project that says nothing of its code rules is refused with the command that connects them', async () => {
    const root = await project(CLEAN);
    const declare = (rules: object) =>
      writeFile(
        path.join(root, '.passport.json'),
        JSON.stringify({
          schemaVersion: 1,
          identity: { repositoryId: 'owner/fixture' },
          rules: { scan: { roots: ['src'] }, ...rules },
        }),
      );
    await declare({});
    const silent = await check(root);
    expect(silent.code).toBe(1);
    expect(silent.err).toContain('declares no rules.biomeProfile');
    expect(silent.err).toContain('devkit quality connect');
    expect(silent.err).toContain('❌ quality: policy failed');

    await rm(path.join(root, 'biome.json'));
    await declare({ noBiomeProfile: 'generated code only' });
    const declined = await check(root);
    expect(declined.code).toBe(0);
    expect(declined.out).toContain(
      'skipped: policy — rules.noBiomeProfile: generated code only',
    );
    expect(declined.out).toContain('skipped: biome — there is no biome.json');
    expect(declined.out).toContain(
      'skipped: backlog — layout.backlogRoots is not declared',
    );

    /* A declared profile with nothing to run it is a refusal, not a step passed over. */
    await declare({ biomeProfile: 'strict' });
    const empty = await check(root);
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('biome.json could not be read');

    await declare({ biomeProfile: 'strict', noBiomeProfile: 'both at once' });
    const both = await check(root);
    expect(both.code).toBe(1);
    expect(both.err).toContain('declines the profile rules.biomeProfile declares');
  });

  test('a project without Biome installed is told, not passed', async () => {
    const root = await project(CLEAN);
    await Bun.$`rm -f ${path.join(root, 'node_modules/.bin/biome')}`.quiet();
    const run = await check(root);
    expect(run.code).toBe(1);
    expect(run.err).toContain('Biome is not installed in this project');
  });
});
