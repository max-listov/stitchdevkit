import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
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
      '✅ typescript coverage: 1 file(s) typechecked by 1 tsconfig.json',
    );
    expect(run.out).toContain('→ import boundary');
    expect(run.out).toContain('✅ quality');
  });

  test('declaration inspection shares the real check argument boundary', async () => {
    const root = await project(CLEAN);
    const accepted = await check(root, ['--help']);
    expect(accepted.code).toBe(0);
    expect(accepted.out).toContain('→ semantic scan');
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
      '✅ typescript coverage: 2 file(s) typechecked by 1 tsconfig.json',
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
