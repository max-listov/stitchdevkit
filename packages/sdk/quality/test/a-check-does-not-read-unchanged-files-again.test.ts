import { expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { CheckMemory } from '../src/check-memory.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const MODULES = path.resolve(PACKAGE_ROOT, '../../../node_modules');

const FILES: Record<string, string> = {
  '.passport.json': `${JSON.stringify(
    {
      schemaVersion: 1,
      identity: { repositoryId: 'example/remembered' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
    },
    null,
    2,
  )}\n`,
  'package.json': `${JSON.stringify({ name: 'remembered', private: true, dependencies: { zod: '4.0.0' } }, null, 2)}\n`,
  'biome.json': `${JSON.stringify(
    {
      vcs: { enabled: true, clientKind: 'git', useIgnoreFile: true },
      files: { includes: ['src/**'] },
      formatter: { indentStyle: 'space' },
      json: { formatter: { enabled: false } },
      plugins: ['./no-forbidden.grit'],
      linter: {
        rules: {
          preset: 'none',
          suspicious: { noDebugger: 'error', noImportCycles: 'error' },
        },
      },
    },
    null,
    2,
  )}\n`,
  'no-forbidden.grit':
    'language js\n\n`forbidden($_)` as $call where {\n  register_diagnostic(span = $call, message = "forbidden here", severity = "error")\n}\n',
  '.gitignore': 'node_modules\n',
  'src/index.ts':
    'import { z } from "zod";\nimport { left } from "./left.ts";\n\nconsole.log(left(), z);\n',
  'src/left.ts':
    'import { right } from "./right.ts";\n\nexport const left = () => right;\n',
  'src/right.ts': 'export const right = 1;\n',
  'src/filter.ts': 'export interface Filter {\n  depth?: number;\n}\n',
  'src/find.ts':
    'import type { Filter } from "./filter.ts";\n\nfunction find(filter: Filter = {}) {\n  return filter.depth;\n}\nconsole.log(find());\n',
};

async function repository(over: Record<string, string> = {}) {
  const [root, home] = await Promise.all([
    tempRoot('remember-'),
    tempRoot('remember-home-'),
  ]);
  const write = async (file: string, text: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  for (const [file, text] of Object.entries({ ...FILES, ...over }))
    await write(file, text);
  await typecheckedBy(root, ['src/**/*.ts']);
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  for (const name of ['.bin/biome', 'zod'])
    await symlink(path.join(MODULES, name), path.join(root, 'node_modules', name));
  requireProcessSync(['git', 'init', '-q', '-b', 'main'], root);
  const check = async (...args: string[]) => {
    const said: string[] = [];
    const wrong: string[] = [];
    const code = await runSemanticCli(['check', ...args], {
      cwd: root,
      packageRoot: PACKAGE_ROOT,
      environment: { HOME: home, PATH: Bun.env.PATH },
      out: (line) => said.push(line),
      err: (line) => wrong.push(line),
    });
    /* How long it took is of the run and not of the tree. */
    const about = wrong.filter((line) => !line.startsWith('→ '));
    return {
      code,
      out: said.join('\n'),
      err: about.join('\n').replace(/Checked \d+ files? in .*/g, 'Checked'),
    };
  };
  return { root, home, write, check };
}

test('a check of the same files answers from its memory, and `--fresh` does not', async () => {
  const { check, write } = await repository();
  const first = await check();
  expect(first.code, `${first.out}\n${first.err}`).toBe(0);
  expect(first.out).not.toContain('nothing changed since');
  const again = await check();
  expect(again.code).toBe(0);
  expect(again.out).toMatch(
    /→ biome\n {3}nothing changed since \S+ \S+, when it was clean/,
  );
  expect((await check('--fresh')).out).not.toContain('nothing changed since');
  await write('src/right.ts', 'export const right = 2;\n');
  const changed = await check();
  expect(changed.code).toBe(0);
  expect(changed.out).toMatch(
    /→ biome\n {3}1 changed file\(s\) read; \d+ were clean before/,
  );
});

/** What one edit breaks, in the file that changed or in another one. */
const BROKEN: Record<
  string,
  { files: Record<string, string>; says: string; code?: number }
> = {
  'a rule of Biome in the changed file': {
    files: { 'src/right.ts': 'debugger;\nexport const right = 1;\n' },
    says: 'noDebugger',
  },
  'the form of the changed file': {
    files: { 'src/right.ts': 'export const right  =  1\n' },
    says: 'Formatter would have printed',
  },
  'a rule of a plugin in the changed file': {
    files: { 'src/right.ts': 'export const right = 1;\nforbidden(1);\n' },
    says: 'forbidden here',
  },
  'a cycle through files nobody changed': {
    files: {
      'src/right.ts':
        'import { left } from "./left.ts";\n\nexport const right = () => left;\n',
    },
    says: 'noImportCycles',
  },
  'a new rule in files nobody changed': {
    files: {
      'biome.json': (FILES['biome.json'] ?? '').replace(
        '"suspicious": {',
        '"suspicious": {\n        "noConsole": "error",',
      ),
    },
    says: 'noConsole',
  },
  'a rule of a plugin in files nobody changed': {
    files: {
      'no-forbidden.grit': (FILES['no-forbidden.grit'] ?? '').replace(
        'forbidden($_)',
        'left()',
      ),
    },
    says: 'forbidden here',
  },
  'a rule of the scan in the changed file': {
    files: {
      'src/right.ts': 'export let right = 1;\ntry {\n  right = 2;\n} catch {}\n',
    },
    says: 'Handle, log or rethrow the error',
  },
  'an export of a file nobody changed that lost its reader': {
    files: { 'src/left.ts': 'export const left = () => 1;\n' },
    says: '"right" is exported',
  },
  'a default of a file nobody changed that lacks what its type now asks': {
    files: { 'src/filter.ts': 'export interface Filter {\n  depth: number;\n}\n' },
    says: 'src/find.ts:3',
    code: 0,
  },
  'an import of a file nobody changed that lost its package': {
    files: {
      'package.json': `${JSON.stringify({ name: 'remembered', private: true }, null, 2)}\n`,
    },
    says: 'zod is not declared',
  },
};

test.each(Object.entries(BROKEN))(
  'a memory hides nothing: %s',
  async (_name, { files, says, code = 1 }) => {
    const { check, write } = await repository();
    const clean = await check();
    expect(clean.code, clean.err).toBe(0);
    for (const [file, text] of Object.entries(files)) await write(file, text);
    const [remembering, fresh] = [await check(), await check('--fresh')];
    expect(remembering.code).toBe(code);
    expect(fresh.code).toBe(code);
    expect(`${remembering.out}\n${remembering.err}`).toContain(says);
    expect(clean.out).not.toContain(says);
    expect(remembering.err).toBe(fresh.err);
    /* What failed is not remembered as clean. */
    expect((await check()).err).toBe(fresh.err);
    for (const file of Object.keys(files)) await write(file, FILES[file] ?? '');
    expect((await check()).code).toBe(0);
  },
);

/** In parts: a check of this repository would take the whole comment for one of its own. */
const SILENCED = ['// biome-ignore', 'lint/suspicious/noImportCycles: a fixture'].join(
  ' ',
);

test('a comment that silences a cycle is idle once the cycle is gone from the other file', async () => {
  const { check, write } = await repository({
    'src/left.ts': `${SILENCED}\nimport { right } from "./right.ts";\n\nexport const left = () => right;\n`,
    'src/right.ts': `${SILENCED}\nimport { left } from "./left.ts";\n\nexport const right = () => left;\n`,
  });
  const clean = await check();
  expect(clean.code, clean.err).toBe(0);
  await write('src/right.ts', FILES['src/right.ts'] ?? '');
  const said = await check();
  expect(said.code).toBe(1);
  expect(said.err).toContain('src/left.ts');
  expect(said.err).toContain('suppressions/unused');
});

test('an answer belongs to the code that gave it, to the files and to the packages', async () => {
  const { root, home, write } = await repository();
  const open = async (code = 'one') => {
    const memory = await CheckMemory.open({
      root,
      repository: 'example/remembered',
      environment: { HOME: home },
      code,
    });
    if (memory === null) throw new Error('no memory');
    return memory;
  };
  const answerOf = async (memory: CheckMemory) =>
    (await memory.answer('step', [memory.tree.digest, memory.installed], z.string()))
      ?.value ?? null;
  const first = await open();
  expect(await answerOf(first)).toBeNull();
  await first.keepAnswer('step', [first.tree.digest, first.installed], 'clean');
  await first.keepCleanFiles('step', ['way'], [['a.ts', 'text']]);
  expect(await answerOf(await open())).toBe('clean');
  expect(await answerOf(await open('two'))).toBeNull();
  expect((await (await open()).cleanFiles('step', ['way']))('a.ts', 'text')).toBeTrue();
  expect((await (await open()).cleanFiles('step', ['way']))('a.ts', 'other')).toBeFalse();
  expect(
    (await (await open()).cleanFiles('step', ['other']))('a.ts', 'text'),
  ).toBeFalse();
  expect(
    (await (await open('two')).cleanFiles('step', ['way']))('a.ts', 'text'),
  ).toBeFalse();
  await mkdir(path.join(root, 'node_modules/another'));
  expect(await answerOf(await open())).toBeNull();
  /* A file written while a step reads it: what the step saw is not known. */
  const reading = await open();
  expect(await reading.isUnchanged()).toBeTrue();
  await write('src/right.ts', FILES['src/right.ts'] ?? '');
  expect(await reading.isUnchanged()).toBeFalse();
});

test('a configuration that Git ignores is a part of what the compiler reads', async () => {
  const { check, write } = await repository();
  await write('.gitignore', 'node_modules\ngenerated\n');
  await write('generated/base.json', '{ "include": ["../src/**/*.ts"] }\n');
  await write('tsconfig.json', '{ "extends": "./generated/base.json" }\n');
  const clean = await check();
  expect(clean.code, clean.err).toBe(0);
  await write('generated/base.json', '{ "include": ["../src/index.ts"] }\n');
  const said = await check();
  expect(said.code).toBe(1);
  expect(said.err).toContain('src/filter.ts');
});

test('a memory that cannot be read is an empty one', async () => {
  const { check, home } = await repository();
  expect((await check()).code).toBe(0);
  const folder = path.join(home, '.cache/stitchdevkit/quality-check');
  for (const file of new Bun.Glob('*/*.json').scanSync(folder)) {
    const kept = await readFile(path.join(folder, file), 'utf8');
    await writeFile(path.join(folder, file), kept.slice(0, kept.length >> 1));
  }
  const again = await check();
  expect(again.code, again.err).toBe(0);
  expect(again.out).not.toContain('nothing changed since');
});
