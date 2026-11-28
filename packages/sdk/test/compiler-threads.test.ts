import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  COMPILER_THREADS_ENVIRONMENT,
  compilerThreadArguments,
} from '../src/compiler-threads.ts';

const tempRoot = temporaryRoots();

test('the compiler fans out unless the host says it is full', () => {
  expect(compilerThreadArguments({})).toEqual([]);
  expect(compilerThreadArguments({ [COMPILER_THREADS_ENVIRONMENT]: '' })).toEqual([]);
  expect(compilerThreadArguments({ [COMPILER_THREADS_ENVIRONMENT]: 'all' })).toEqual([]);
  expect(compilerThreadArguments({ [COMPILER_THREADS_ENVIRONMENT]: 'one' })).toEqual([
    '--singleThreaded',
  ]);
});

test('a misspelt value is refused, never read as the default it would restore', () => {
  for (const value of ['One', '1', 'single', 'true'])
    expect(() =>
      compilerThreadArguments({ [COMPILER_THREADS_ENVIRONMENT]: value }),
    ).toThrow(`compiler-threads-invalid: ${COMPILER_THREADS_ENVIRONMENT} is "${value}"`);
});

/** Every emitted file and its bytes. */
async function emitted(directory: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files.set(path.relative(directory, file), await readFile(file, 'utf8'));
  }
  return files;
}

test('one thread emits the same JavaScript and the same declaration files as all of them', async () => {
  const root = await tempRoot('compiler-threads-');
  const sources = path.join(root, 'src');
  await mkdir(sources);
  await writeFile(
    path.join(sources, 'a.ts'),
    "import { b } from './b.ts';\nexport const a = (): number => b() + 1;\nexport interface Shape { readonly id: string }\n",
  );
  await writeFile(
    path.join(sources, 'b.ts'),
    'export const b = () => ({ n: 1 }).n;\nexport const make = <T>(value: T) => [value] as const;\n',
  );
  await writeFile(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
        strict: true,
        declaration: true,
        rewriteRelativeImportExtensions: true,
        rootDir: 'src',
        outDir: 'out',
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
  );
  const compiler = path.join(
    path.dirname(Bun.resolveSync('typescript/package.json', import.meta.dir)),
    'bin/tsc',
  );
  const outputs: Array<Map<string, string>> = [];
  for (const threads of ['all', 'one']) {
    const arguments_ = compilerThreadArguments({
      [COMPILER_THREADS_ENVIRONMENT]: threads,
    });
    await requireProcess(
      [
        'bun',
        compiler,
        '-p',
        'tsconfig.json',
        '--outDir',
        `out-${threads}`,
        ...arguments_,
      ],
      root,
    );
    outputs.push(await emitted(path.join(root, `out-${threads}`)));
  }
  const [all, one] = outputs;
  expect([...(all?.keys() ?? [])].sort()).toEqual(['a.d.ts', 'a.js', 'b.d.ts', 'b.js']);
  expect([...(one?.keys() ?? [])].sort()).toEqual([...(all?.keys() ?? [])].sort());
  // The JavaScript is the same bytes. The declarations may print an inferred union in another
  // order (see `compilerThreadArguments`), so they are held to the files they declare, not to bytes.
  for (const file of ['a.js', 'b.js']) expect(one?.get(file)).toBe(all?.get(file));
  // The emit rewrote the extension in the JavaScript, as the package build relies on.
  expect(one?.get('a.js')).toContain("from './b.js'");
});
