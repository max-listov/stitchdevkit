import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import {
  libraryPreparedKey,
  prepareLibraryOnce,
} from '../src/package-library-prepared-cache.ts';

const tempRoot = temporaryRoots();

/** A staged tree as staging leaves it: sources the preparation replaces, a manifest it rewrites. */
async function stagedSource(root: string, name: string, version = '1.0.0') {
  const staged = path.join(root, name);
  await mkdir(path.join(staged, 'src'), { recursive: true });
  await writeFile(path.join(staged, 'src/entry.ts'), 'export const entry = 1;\n');
  await writeFile(path.join(staged, 'package.json'), JSON.stringify({ version }));
  return staged;
}

/**
 * A stand-in preparation that counts itself and does what a real one does to the tree; `read` is
 * what its builds read. The private directory has a mode no umask leaves, so a restore that kept
 * the umask's mode would not give the same tree back.
 */
function countedPreparation(
  staged: string,
  counter: { prepared: number },
  read: readonly string[] = [],
) {
  return async (): Promise<readonly string[]> => {
    counter.prepared += 1;
    await writeFile(path.join(staged, 'src/entry.js'), 'export const entry = 1;\n');
    await chmod(path.join(staged, 'src/entry.js'), 0o755);
    await mkdir(path.join(staged, 'lib/private'), { recursive: true });
    await chmod(path.join(staged, 'lib/private'), 0o751);
    await writeFile(
      path.join(staged, 'package.json'),
      '{"version":"1.0.0","packed":true}\n',
    );
    await Bun.file(path.join(staged, 'src/entry.ts')).delete();
    return read;
  };
}

async function treeOf(root: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const mode = ((await stat(file)).mode & 0o777).toString(8);
    tree[path.relative(root, file)] = entry.isFile()
      ? `${mode} ${await readFile(file, 'utf8')}`
      : `${mode} directory`;
  }
  return tree;
}

test('a run prepares one name once and gives the same tree back after, in place of the staged one', async () => {
  const root = await tempRoot('library-prepared-');
  const cacheRoot = path.join(root, 'cache');
  const counter = { prepared: 0 };

  const first = await stagedSource(root, 'first');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'k',
    staged: first,
    prepare: countedPreparation(first, counter),
  });
  expect(counter.prepared).toBe(1);

  /* Restored, not prepared: the second tree is the first, file for file and mode for mode. */
  const second = await stagedSource(root, 'second');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'k',
    staged: second,
    prepare: countedPreparation(second, counter),
  });
  expect(counter.prepared).toBe(1);
  expect(await treeOf(second)).toEqual(await treeOf(first));
  expect(await treeOf(second)).not.toHaveProperty('src/entry.ts');

  /* What comes back is what was kept: a mark put into the kept tree is in the next one. */
  await writeFile(path.join(cacheRoot, 'prepared-k/package/src/entry.js'), 'marked\n');
  const third = await stagedSource(root, 'third');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'k',
    staged: third,
    prepare: countedPreparation(third, counter),
  });
  expect(await readFile(path.join(third, 'src/entry.js'), 'utf8')).toBe('marked\n');

  /* Another name is a real preparation. */
  const other = await stagedSource(root, 'other');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'other',
    staged: other,
    prepare: countedPreparation(other, counter),
  });
  expect(counter.prepared).toBe(2);
  expect((await readdir(cacheRoot)).sort()).toEqual(['prepared-k', 'prepared-other']);
});

test('processes asking for one name at once prepare it once', async () => {
  const root = await tempRoot('library-prepared-once-');
  const cacheRoot = path.join(root, 'cache');
  const counter = { prepared: 0 };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = async (name: string) => {
    const staged = await stagedSource(root, name);
    const prepare = countedPreparation(staged, counter);
    await prepareLibraryOnce({
      cacheRoot,
      key: 'k',
      staged,
      prepare: async () => {
        const read = await prepare();
        await held;
        return read;
      },
    });
    return readFile(path.join(staged, 'package.json'), 'utf8');
  };
  const runs = ['a', 'b', 'c'].map(worker);
  await until(() => counter.prepared === 1);
  release();
  expect(new Set(await Promise.all(runs))).toEqual(
    new Set(['{"version":"1.0.0","packed":true}\n']),
  );
  expect(counter.prepared).toBe(1);
});

test('a failed preparation keeps nothing and leaves the name to the next caller', async () => {
  const root = await tempRoot('library-prepared-failed-');
  const cacheRoot = path.join(root, 'cache');
  const staged = await stagedSource(root, 'failed');
  await expect(
    prepareLibraryOnce({
      cacheRoot,
      key: 'k',
      staged,
      prepare: () => Promise.reject(new Error('emit failed')),
    }),
  ).rejects.toThrow('emit failed');
  expect(await readdir(cacheRoot)).toEqual([]);
  const counter = { prepared: 0 };
  const next = await stagedSource(root, 'next');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'k',
    staged: next,
    prepare: countedPreparation(next, counter),
  });
  expect(counter.prepared).toBe(1);
});

test('the name of a preparation is its inputs, wherever the tree is, and the version is one of them', async () => {
  const root = await tempRoot('library-prepared-key-');
  const here = await stagedSource(root, 'here');
  const elsewhere = await stagedSource(path.join(root, 'deeper/still'), 'elsewhere');
  const relabelled = await stagedSource(root, 'relabelled', '1.0.1');
  const key = (staged: string, emitKey = 'emit') =>
    libraryPreparedKey({ emitKey, staged });
  expect(await key(elsewhere)).toBe(await key(here));
  expect(await key(relabelled)).not.toBe(await key(here));
  expect(await key(here, 'another compilation')).not.toBe(await key(here));
});

test('the packer that prepares, the Bun that bundles and the platform are each in the name', async () => {
  const root = await tempRoot('library-prepared-context-');
  const staged = await stagedSource(root, 'staged');
  const packer = path.join(root, 'packer');
  await mkdir(packer);
  await writeFile(path.join(packer, 'pack.ts'), 'export const pack = 1;\n');
  const running = { packer, bun: '1.0.0', platform: 'linux-x64' };
  const key = (context: typeof running) =>
    libraryPreparedKey({ emitKey: 'emit', staged, context });
  const base = await key(running);
  expect(await key({ ...running })).toBe(base);
  expect(await key({ ...running, bun: '1.0.1' })).not.toBe(base);
  expect(await key({ ...running, platform: 'linux-arm64' })).not.toBe(base);
  await writeFile(path.join(packer, 'pack.ts'), 'export const pack = 2;\n');
  expect(await key(running)).not.toBe(base);
});

test('a kept preparation whose installed files changed is refused, not given back', async () => {
  const root = await tempRoot('library-prepared-installed-');
  const cacheRoot = path.join(root, 'cache');
  const installed = path.join(root, 'node_modules/bundled');
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(installed, 'package.json'), '{"version":"1.0.0"}\n');
  await writeFile(path.join(installed, 'LICENSE'), 'licence\n');
  await writeFile(path.join(installed, 'index.js'), 'export const bundled = 1;\n');
  const counter = { prepared: 0 };
  const first = await stagedSource(root, 'first');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'k',
    staged: first,
    prepare: countedPreparation(first, counter, [
      path.join(installed, 'index.js'),
      path.join(first, 'package.json'),
    ]),
  });
  const embedded = JSON.parse(
    await readFile(path.join(cacheRoot, 'prepared-k/embedded.json'), 'utf8'),
  );
  expect(Object.keys(embedded).sort()).toEqual(
    ['LICENSE', 'index.js', 'package.json']
      .map((file) => path.join(installed, file))
      .sort(),
  );

  /* Unchanged installed files: restored. */
  const second = await stagedSource(root, 'second');
  await prepareLibraryOnce({
    cacheRoot,
    key: 'k',
    staged: second,
    prepare: countedPreparation(second, counter),
  });
  expect(counter.prepared).toBe(1);

  const changes: readonly (readonly [string, string])[] = [
    ['index.js', 'export const bundled = 2;\n'],
    ['package.json', '{"version":"1.0.1"}\n'],
  ];
  for (const [file, changed] of changes) {
    const original = await readFile(path.join(installed, file), 'utf8');
    await writeFile(path.join(installed, file), changed);
    const next = await stagedSource(root, `after-${file}`);
    await expect(
      prepareLibraryOnce({
        cacheRoot,
        key: 'k',
        staged: next,
        prepare: countedPreparation(next, counter),
      }),
    ).rejects.toThrow(
      `library-prepared-installed-changed: ${path.join(installed, file)}`,
    );
    await writeFile(path.join(installed, file), original);
  }
  expect(counter.prepared).toBe(1);
});

/*
 * The bundler names each module it inlines by its path from the directory it runs in; the packer
 * leaves those comments out, so the archive of one tree is the same bytes from any directory.
 */
test('the private terminal core is the same bytes whichever directory the packer runs in', async () => {
  const root = await tempRoot('library-terminal-core-');
  const packageRoot = path.resolve(import.meta.dir, '..');
  const builder = path.join(root, 'build.ts');
  await writeFile(
    builder,
    `import { mkdir } from 'node:fs/promises';
import { buildTerminalCore } from ${JSON.stringify(path.join(packageRoot, 'src/package-runtime-helpers.ts'))};
const staged = process.argv[2];
await mkdir(staged + '/release/src', { recursive: true });
await mkdir(staged + '/types/release/src', { recursive: true });
await buildTerminalCore(${JSON.stringify(packageRoot)}, staged);
`,
  );
  const built: string[] = [];
  for (const cwd of [root, path.join(root, 'a/b/c')]) {
    await mkdir(cwd, { recursive: true });
    const staged = path.join(cwd, 'staged');
    const result = await runProcess(['bun', builder, staged], cwd);
    expect(result.exitCode).toBe(0);
    built.push(await readFile(path.join(staged, 'release/src/terminal-core.js'), 'utf8'));
  }
  expect(built[1]).toBe(built[0]);
  expect(built[0]).not.toContain('node_modules/');
});
