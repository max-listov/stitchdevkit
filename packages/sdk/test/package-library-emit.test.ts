import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { moduleSpecifiers } from '../src/module-specifiers.ts';
import { emitLibrary } from '../src/package-library-emit.ts';
import { compileLibraryEmitOnce } from '../src/package-library-emit-cache.ts';
import { stageLibrarySource } from '../src/package-library-source.ts';
import { linkLibraryCompiler } from './fixtures/library-compiler.ts';

const tempRoot = temporaryRoots();

const TSCONFIG = {
  compilerOptions: {
    target: 'ESNext',
    module: 'Preserve',
    moduleResolution: 'Bundler',
    strict: true,
    skipLibCheck: true,
    types: ['bun'],
  },
};

const FIXTURE: Record<string, string> = {
  'src/entry.ts': `#!/usr/bin/env bun
import { file } from './file.ts';
import { directory } from './directory/index.ts';
import type { Shape } from './shape.ts';
export * from './reexport.ts';
export const lazy = () => import('./lazy.ts');
export const resource = 'src/index.ts';
export const generated = "export * from './generated';";
// import './comment.ts';
export const shape: Shape = { file, directory };
if (import.meta.main) console.log(JSON.stringify([file, directory, shape]));
`,
  'src/file.ts': "export const file = 'file';\n",
  'src/directory/index.ts': "export const directory = 'directory';\n",
  'src/shape.ts': 'export interface Shape { file: string; directory: string }\n',
  'src/reexport.ts': "export const reexport = 'reexport';\n",
  'src/lazy.ts': "export const lazy = 'lazy';\n",
  'release/src/index.ts': "export { file } from '../../src/file.ts';\n",
  'quality/src/index.ts': "export const quality = 'quality';\n",
};

/** A package laid out like the SDK: three source roots, staged the way the packer stages them. */
async function emittedFixture(
  prefix: string,
  options: {
    cacheRoot?: string | null;
    edit?: (packageRoot: string) => Promise<void>;
  } = {
    cacheRoot: null,
  },
) {
  const root = await tempRoot(prefix);
  const packageRoot = path.join(root, 'package');
  const staged = path.join(root, 'staged');
  const scratch = path.join(root, 'scratch');
  await mkdir(scratch);
  await mkdir(packageRoot);
  await linkLibraryCompiler(root);
  await writeFile(path.join(packageRoot, 'tsconfig.json'), JSON.stringify(TSCONFIG));
  await writeFile(path.join(packageRoot, 'package.json'), '{}');
  for (const [relative, text] of Object.entries(FIXTURE)) {
    await mkdir(path.dirname(path.join(packageRoot, relative)), { recursive: true });
    await writeFile(path.join(packageRoot, relative), text);
  }
  await chmod(path.join(packageRoot, 'src/entry.ts'), 0o755);
  await options.edit?.(packageRoot);
  await stageLibrarySource({
    packageRoot,
    staged,
    files: ['src', 'release/src', 'quality/src'],
  });
  await emitLibrary(packageRoot, staged, scratch, {
    cacheRoot: options.cacheRoot ?? null,
  });
  return { packageRoot, staged };
}

async function treeBytes(root: string): Promise<Record<string, string>> {
  const bytes: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      bytes[path.relative(root, file)] = await readFile(file, 'utf8');
    }
  return bytes;
}

test('a run compiles one library input once and restores the same bytes after', async () => {
  const cacheRoot = await tempRoot('library-emit-cache-');
  const compiled = await emittedFixture('library-emit-uncached-');
  const first = await emittedFixture('library-emit-first-', { cacheRoot });
  expect(await readdir(cacheRoot)).toHaveLength(1);
  /* What the cache gives back is what the compiler gives, file for file, mode for mode. */
  expect(await treeBytes(first.staged)).toEqual(await treeBytes(compiled.staged));

  /* Restored, not recompiled: a mark put into the kept output comes back in the next tree. */
  const [key] = await readdir(cacheRoot);
  const kept = path.join(cacheRoot, key ?? 'missing', 'src/file.js');
  await writeFile(kept, `${await readFile(kept, 'utf8')}// restored\n`);
  const second = await emittedFixture('library-emit-second-', { cacheRoot });
  expect(await readFile(path.join(second.staged, 'src/file.js'), 'utf8')).toContain(
    '// restored',
  );
  expect((await stat(path.join(second.staged, 'src/entry.js'))).mode & 0o777).toBe(0o755);

  /* Changing only package.json version reuses the kept emit while preserving the new manifest. */
  const relabelled = await emittedFixture('library-emit-version-', {
    cacheRoot,
    edit: (packageRoot) =>
      writeFile(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ version: '9.9.9' }, null, 2),
      ),
  });
  expect(await readdir(cacheRoot)).toHaveLength(1);
  expect(await readFile(path.join(relabelled.staged, 'src/file.js'), 'utf8')).toContain(
    '// restored',
  );
  expect(
    JSON.parse(await readFile(path.join(relabelled.staged, 'package.json'), 'utf8')),
  ).toEqual({ version: '9.9.9' });

  /* Changing another manifest field is a new key and compiles again. */
  const changedManifest = await emittedFixture('library-emit-manifest-', {
    cacheRoot,
    edit: (packageRoot) =>
      writeFile(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({ version: '9.9.9', type: 'module' }),
      ),
  });
  expect(await readdir(cacheRoot)).toHaveLength(2);
  expect(
    await readFile(path.join(changedManifest.staged, 'src/file.js'), 'utf8'),
  ).not.toContain('// restored');

  /* A changed input is another key and a real compilation. */
  const changed = await emittedFixture('library-emit-changed-', {
    cacheRoot,
    edit: (packageRoot) =>
      writeFile(
        path.join(packageRoot, 'src/file.ts'),
        "export const file = 'changed';\n",
      ),
  });
  expect(await readdir(cacheRoot)).toHaveLength(3);
  const recompiled = await readFile(path.join(changed.staged, 'src/file.js'), 'utf8');
  expect(recompiled).toContain("'changed'");
  expect(recompiled).not.toContain('// restored');

  /* So is a changed compiler configuration, even one that changes no byte of the output. */
  await emittedFixture('library-emit-config-', {
    cacheRoot,
    edit: (packageRoot) =>
      writeFile(
        path.join(packageRoot, 'tsconfig.json'),
        JSON.stringify({
          ...TSCONFIG,
          compilerOptions: { ...TSCONFIG.compilerOptions, noImplicitOverride: true },
        }),
      ),
  });
  expect(await readdir(cacheRoot)).toHaveLength(4);
});

test('the compiler emits .js specifiers in both JavaScript and declarations', async () => {
  const { staged } = await emittedFixture('library-emit-specifiers-');
  const emitted = await readFile(path.join(staged, 'src/entry.js'), 'utf8');
  expect(moduleSpecifiers('entry.js', emitted).map((edge) => edge.value)).toEqual([
    './file.js',
    './directory/index.js',
    './reexport.js',
    './lazy.js',
  ]);
  // Resource strings, comments and the entry guard are not module edges and stay as written.
  expect(emitted).toContain("'src/index.ts'");
  expect(emitted).toContain("export * from './generated';");
  expect(emitted).toContain('import.meta.main');
  expect(emitted.startsWith('#!/usr/bin/env bun\n')).toBe(true);
  const declarations = await readFile(path.join(staged, 'types/src/entry.d.ts'), 'utf8');
  expect(moduleSpecifiers('entry.d.ts', declarations).map((edge) => edge.value)).toEqual([
    './shape.js',
    './reexport.js',
    './lazy.js',
  ]);
});

test('the staged package carries emitted JavaScript only, with the source mode kept', async () => {
  const { staged } = await emittedFixture('library-emit-staged-');
  const files = async (directory: string) =>
    (await readdir(path.join(staged, directory), { recursive: true })).sort();
  expect(await files('src')).toEqual([
    'directory',
    'directory/index.js',
    'entry.js',
    'file.js',
    'lazy.js',
    'reexport.js',
    'shape.js',
  ]);
  expect((await stat(path.join(staged, 'src/entry.js'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(staged, 'src/file.js'))).mode & 0o777).toBe(0o644);
});

test('explicit file and directory entrypoints mean the same in source under Bun and as emitted under Node', async () => {
  const { packageRoot, staged } = await emittedFixture('library-emit-runtime-');
  const expected = '["file","directory",{"file":"file","directory":"directory"}]';
  expect(await requireProcess(['bun', 'src/entry.ts'], packageRoot)).toBe(expected);
  expect(await requireProcess(['node', 'src/entry.js'], staged)).toBe(expected);
});

/*
 * Workers that miss one key together compile it once: the others wait for the published output.
 * Three compilers of the same library at once took a gate run past its memory envelope.
 */
test('workers missing one key at once compile it once and all restore its output', async () => {
  const root = await tempRoot('library-emit-once-');
  const cacheRoot = path.join(root, 'cache');
  let compiled = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = async (name: string) => {
    const staged = path.join(root, name);
    await mkdir(staged, { recursive: true });
    await compileLibraryEmitOnce({
      cacheRoot,
      key: 'k',
      staged,
      before: new Map(),
      compile: async () => {
        compiled += 1;
        await held;
        await writeFile(path.join(staged, 'out.js'), 'emitted\n');
      },
    });
    return readFile(path.join(staged, 'out.js'), 'utf8');
  };
  const runs = ['a', 'b', 'c'].map(worker);
  await until(() => compiled === 1);
  release();
  expect(await Promise.all(runs)).toEqual(['emitted\n', 'emitted\n', 'emitted\n']);
  expect(compiled).toBe(1);
  expect(await readdir(cacheRoot)).toEqual(['k']);
});

test('a hold left by a process that is gone is taken over, not waited out', async () => {
  const root = await tempRoot('library-emit-orphan-');
  const cacheRoot = path.join(root, 'cache');
  /* Above any pid the kernel hands out, so no process can hold it. */
  const gone = 2 ** 31 - 1;
  await mkdir(path.join(cacheRoot, 'k.hold'), { recursive: true });
  await writeFile(path.join(cacheRoot, 'k.hold/pid'), String(gone));
  const staged = path.join(root, 'staged');
  await mkdir(staged, { recursive: true });
  let compiled = 0;
  await compileLibraryEmitOnce({
    cacheRoot,
    key: 'k',
    staged,
    before: new Map(),
    compile: async () => {
      compiled += 1;
      await writeFile(path.join(staged, 'out.js'), 'emitted\n');
    },
  });
  expect(compiled).toBe(1);
  expect(await readdir(cacheRoot)).toEqual(['k']);
});
