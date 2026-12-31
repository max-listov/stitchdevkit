import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { findProgramBuildScripts } from '../src/program-build-scripts.ts';
import { listRepositoryFiles } from '../src/repository-files.ts';
import { findSemanticFindings } from '../src/semantic-policy.ts';
import { evaluateQuality } from '../src/verdict.ts';

const tempRoot = temporaryRoots();
const RULE = 'program-compiled-in-place';
/* The sources below are words for the rule, and none of them makes a folder here. */
const MAKE_FOLDER = 'mkdtemp';

/** The lines the rule refuses in one source. */
async function found(lines: readonly string[], name = 'build.ts'): Promise<number[]> {
  const root = await tempRoot('devkit-program-compile-');
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.join('\n')}\n`);
  return findSemanticFindings([file], { root })
    .filter(({ rule }) => rule === RULE)
    .map(({ line }) => line);
}

/** What the rule refuses in the scripts of a repository, as `file:line`. */
async function foundInScripts(files: Record<string, string>): Promise<string[]> {
  const root = await tempRoot('devkit-program-scripts-');
  await git(root, 'init', '-q');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return (await findProgramBuildScripts(root, await listRepositoryFiles(root))).map(
    ({ file, line }) => `${path.relative(root, file)}:${line}`,
  );
}

test('Bun.build with compile is refused, however its options are given', async () => {
  expect(
    await found([
      "import { build } from 'bun';",
      "await Bun.build({ entrypoints: ['a.ts'], compile: true });",
      "await Bun.build({ entrypoints: ['a.ts'], compile: { outfile: 'a' } });",
      "const options = { entrypoints: ['a.ts'], compile: { outfile: 'a' } };",
      'await Bun.build(options);',
      "await build({ entrypoints: ['a.ts'], compile: true });",
      "const compile = { outfile: 'a' };",
      "await Bun.build({ entrypoints: ['a.ts'], compile });",
    ]),
  ).toEqual([2, 3, 5, 6, 8]);
});

test('bun build --compile is refused where the process stands, however it is started', async () => {
  expect(
    await found([
      "Bun.spawn(['bun', 'build', '--compile', 'a.ts']);",
      "Bun.spawnSync({ cmd: [process.execPath, 'build', 'a.ts', '--compile'], cwd: ROOT });",
      "await runProcess([process.execPath, 'build', '--compile', 'a.ts'], process.cwd());",
      "await run({ command: 'bun', args: ['build', ...(one ? ['--compile'] : [])], cwd: import.meta.dir });",
      'await $`bun build --compile a.ts --outfile a`;',
      'await Bun.$`' + '$' + '{bun} build a.ts --compile`.cwd(ROOT);',
      "execSync('bun build --compile a.ts');",
      "Bun.spawn(['sh', '-c', 'cd app && bun build --compile a.ts']);",
      "const command = ['bun', 'build', '--compile', 'a.ts'];",
      "Bun.spawn(['bun', 'build', '--compile', 'a.ts'], { cwd: join(ROOT, tmpdir()) });",
    ]),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('buildBunProgram and a command in a folder of build output pass', async () => {
  expect(
    await found([
      "await buildBunProgram({ entry: 'a.ts', outputPath: 'a' });",
      `const folder = await ${MAKE_FOLDER}(join(ROOT, 'node_modules', '.cache', 'build-'));`,
      "Bun.spawn(['bun', 'build', '--compile', entry], { cwd: folder });",
      "Bun.spawn(['bun', 'build', '--compile', entry], { cwd: `${ROOT}/node_modules/.cache` });",
      "await runProcess(['bun', 'build', '--compile', entry], join(ROOT, 'dist'));",
      "Bun.spawn(['sh', '-c', 'cd dist && bun build --compile ../a.ts']);",
    ]),
  ).toEqual([]);
});

/* Bun writes the modules of a program by their paths from the working directory. */
test('a temporary folder is enough for a test, and not for a program that is given to others', async () => {
  const lines = [
    `const folder = await ${MAKE_FOLDER}(join(tmpdir(), 'build-'));`,
    "Bun.spawn(['bun', 'build', '--compile', entry], { cwd: folder });",
    "await runProcess(['bun', 'build', '--compile', entry], join(folder, 'work'));",
    "Bun.spawnSync({ cmd: ['bun', 'build', '--compile', entry], cwd: tmpdir() });",
    'await $`bun build --compile ' + '$' + '{entry}`.cwd(folder);',
    'let later;',
    `later = ${MAKE_FOLDER}Sync(tmpdir());`,
    "Bun.spawn(['bun', 'build', '--compile', entry], { cwd: later });",
    "Bun.spawn(['sh', '-c', 'cd $(mktemp -d) && bun build --compile /src/a.ts']);",
  ];
  expect(await found(lines, 'test/build.ts')).toEqual([]);
  expect(await found(lines)).toEqual([2, 3, 4, 5, 8, 9]);
});

test('a bundle, other programs and words about the command pass', async () => {
  expect(
    await found([
      "await Bun.build({ entrypoints: ['a.ts'], outdir: 'dist' });",
      "await Bun.build({ entrypoints: ['a.ts'], compile: false });",
      "Bun.spawn(['bun', 'build', 'a.ts']);",
      "Bun.spawn(['docker', 'compose', 'build']);",
      "throw new Error('bun build --compile failed');",
      '// bun build --compile a.ts',
    ]),
  ).toEqual([]);
});

test('a name that is empty until a hook gives it a folder passes, and one that stays empty is refused', async () => {
  expect(
    await found(
      [
        "let folder = '';",
        "let never = '';",
        `beforeAll(async () => { folder = await ${MAKE_FOLDER}(join(tmpdir(), 'build-')); });`,
        "Bun.spawn(['bun', 'build', '--compile', 'a.ts'], { cwd: folder });",
        "Bun.spawn(['bun', 'build', '--compile', 'a.ts'], { cwd: never });",
      ],
      'test/build.ts',
    ),
  ).toEqual([5]);
});

test('the whole check of a repository names its sources and its scripts, and is green after the fix', async () => {
  const root = await tempRoot('devkit-program-check-');
  await git(root, 'init', '-q');
  const write = async (build: string, source: string) => {
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { build } }, null, 2),
    );
    await writeFile(path.join(root, 'src/build.ts'), source);
  };
  await mkdir(path.join(root, 'src'));
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/demo' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
    }),
  );
  const refused = async () =>
    (await evaluateQuality({ root })).blockingFindings
      .filter(({ rule }) => rule === RULE)
      .map(({ file, line }) => `${file}:${line}`)
      .sort();

  await write(
    'bun build --compile src/a.ts --outfile dist/a',
    "await Bun.build({ entrypoints: ['a.ts'], compile: true });\n",
  );
  expect(await refused()).toEqual(['package.json:4', 'src/build.ts:1']);
  await write(
    'bun src/build.ts',
    "import { buildBunProgram } from 'stitchkit/service-host';\nawait buildBunProgram({ entry: 'a.ts', outputPath: 'dist/a' });\n",
  );
  expect(await refused()).toEqual([]);
});

test('a folder that is only sometimes temporary is refused', async () => {
  expect(
    await found(
      [
        `let folder = await ${MAKE_FOLDER}(tmpdir());`,
        'if (here) folder = process.cwd();',
        "Bun.spawn(['bun', 'build', '--compile', 'a.ts'], { cwd: folder });",
      ],
      'test/build.ts',
    ),
  ).toEqual([3]);
});

test('a reason explains another place, and one that explains nothing is refused', async () => {
  expect(
    await found([
      '// compiles-in: a clone that goes after the build.',
      "Bun.spawn(['bun', 'build', '--compile', 'a.ts'], { cwd: clone });",
      '// compiles-in: the wrapper changes to a folder of its own for the build.',
      'const built = await inOwnFolder(entry, () =>',
      "  Bun.build({ entrypoints: ['a.ts'], compile: true }),",
      ');',
      '// compiles-in: nothing is compiled below.',
      "Bun.spawn(['bun', 'test']);",
    ]),
  ).toEqual([7]);
});

test('scripts of package.json and shell files are read as well', async () => {
  const manifest = (command: string) =>
    JSON.stringify(
      { name: 'demo', scripts: { test: 'bun test', build: command } },
      null,
      2,
    );
  expect(
    await foundInScripts({
      'package.json': manifest('bun build --compile src/a.ts --outfile dist/a'),
      'packages/one/package.json': manifest('bun scripts/build.ts'),
      'packages/two/package.json': manifest('bun build src/a.ts --outdir dist'),
      'packages/three/package.json': manifest(
        'mkdir -p dist && cd dist && bun build --compile ../src/a.ts --outfile a',
      ),
      '.gitignore': 'dist/\n',
      'dist/package.json': manifest('bun build --compile a.ts'),
      'scripts/bare.sh':
        '#!/bin/sh\nset -e\n"$BUN" build src/a.ts \\\n  --compile --outfile a\n',
      'scripts/output.sh':
        '#!/bin/sh\nwork=$(mktemp -d node_modules/.cache/b.XXXX)\n(cd "$work" && bun build --compile ../a.ts)\n',
      'test/temporary.sh':
        '#!/bin/sh\nwork=$(mktemp -d)\n(cd "$work" && bun build --compile /src/a.ts)\n',
      'scripts/temporary.sh':
        '#!/bin/sh\nwork=$(mktemp -d)\n(cd "$work" && bun build --compile /src/a.ts)\n',
      'scripts/back.sh':
        '#!/bin/sh\nwork=$(mktemp -d)\ncd "$work"\ncd "$ROOT"\nbun build --compile a.ts\n',
      'scripts/explained.sh':
        '#!/bin/sh\n# compiles-in: a container that goes after the build.\nbun build --compile a.ts\n',
      'scripts/said.sh': '#!/bin/sh\n# bun build --compile a.ts\necho done\n',
    }),
  ).toEqual([
    'package.json:5',
    'scripts/back.sh:5',
    'scripts/bare.sh:3',
    'scripts/temporary.sh:3',
  ]);
});
