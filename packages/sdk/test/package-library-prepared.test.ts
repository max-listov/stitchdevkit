import { expect, test } from 'bun:test';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { libraryBuildCacheRoot } from '../src/package-library-emit-cache.ts';
import {
  libraryPreparedKey,
  prepareLibraryOnce,
} from '../src/package-library-prepared-cache.ts';
import {
  AuthorPackageSchema,
  packedPackageMetadata,
} from '../src/packed-package-metadata.ts';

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

test('the name of a preparation is its inputs, wherever the tree is, and ignores only manifest version', async () => {
  const root = await tempRoot('library-prepared-key-');
  const here = await stagedSource(root, 'here');
  const elsewhere = await stagedSource(path.join(root, 'deeper/still'), 'elsewhere');
  const relabelled = await stagedSource(root, 'relabelled', '1.0.1');
  const changedDescription = await stagedSource(root, 'changed-description');
  await writeFile(
    path.join(changedDescription, 'package.json'),
    JSON.stringify({ version: '1.0.0', description: 'altered' }),
  );
  const changedDependencies = await stagedSource(root, 'changed-dependencies');
  await writeFile(
    path.join(changedDependencies, 'package.json'),
    JSON.stringify({ version: '1.0.0', dependencies: { zod: '4.6.7' } }),
  );
  const key = (staged: string, emitKey = 'emit', icon: 'release' | 'tree' = 'release') =>
    libraryPreparedKey({ emitKey, staged, icon });
  const base = await key(here);
  expect(await key(elsewhere)).toBe(base);
  expect(await key(relabelled)).toBe(base);
  expect(await key(changedDescription)).not.toBe(base);
  expect(await key(changedDependencies)).not.toBe(base);
  expect(await key(here, 'another compilation')).not.toBe(base);
  /* A release never takes a preparation that carries the icon of a working tree. */
  expect(await key(here, 'emit', 'tree')).not.toBe(base);
});

test('the packer that prepares, the Bun that bundles and the platform are each in the name', async () => {
  const root = await tempRoot('library-prepared-context-');
  const staged = await stagedSource(root, 'staged');
  const packer = path.join(root, 'packer');
  await mkdir(packer);
  await writeFile(path.join(packer, 'pack.ts'), 'export const pack = 1;\n');
  const running = { packer, bun: '1.0.0', platform: 'linux-x64' };
  const key = (context: typeof running) =>
    libraryPreparedKey({ emitKey: 'emit', staged, icon: 'release', context });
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

test('a warm prepared cache reuses the build for a synthetic version, aligns package.json and keeps the updater versionless', async () => {
  const root = await tempRoot('library-prepared-synthetic-version-');
  const workspaceRoot = path.resolve(import.meta.dir, '../../..');
  const sdkRoot = path.resolve(import.meta.dir, '..');
  const runCache = libraryBuildCacheRoot();
  const cacheRoot = runCache ?? path.join(root, 'cache');
  const syntheticVersion = '99.0.1';

  const currentAuthor = AuthorPackageSchema.parse(
    JSON.parse(await readFile(path.join(sdkRoot, 'package.json'), 'utf8')),
  );
  expect(currentAuthor.version).not.toBe(syntheticVersion);

  const syntheticWorkspace = path.join(root, 'synthetic-workspace');
  const syntheticSdk = path.join(syntheticWorkspace, 'packages/sdk');
  await mkdir(syntheticSdk, { recursive: true });
  await copyFile(
    path.join(workspaceRoot, 'bun.lock'),
    path.join(syntheticWorkspace, 'bun.lock'),
  );
  await symlink(
    path.join(workspaceRoot, 'node_modules'),
    path.join(syntheticWorkspace, 'node_modules'),
  );
  // tolerates: workspace setups without a package-local node_modules directory.
  if ((await stat(path.join(sdkRoot, 'node_modules')).catch(() => null))?.isDirectory()) {
    await symlink(
      path.join(sdkRoot, 'node_modules'),
      path.join(syntheticSdk, 'node_modules'),
    );
  }
  const automatic = (await readdir(sdkRoot)).filter((name) =>
    /^(?:readme|licen[cs]e|copying|notice)(?:[._-]|$)/i.test(name),
  );
  for (const entry of new Set([...currentAuthor.files, ...automatic, 'tsconfig.json'])) {
    await cp(path.join(sdkRoot, entry), path.join(syntheticSdk, entry), {
      recursive: true,
    });
  }
  const syntheticAuthor = { ...currentAuthor, version: syntheticVersion };
  await writeFile(
    path.join(syntheticSdk, 'package.json'),
    `${JSON.stringify(syntheticAuthor, null, 2)}\n`,
  );

  const currentOut = path.join(root, 'out-current');
  const syntheticOut = path.join(root, 'out-synthetic');
  const reportFile = path.join(root, 'report.json');
  const runner = path.join(root, 'prepare-both.ts');
  await writeFile(
    runner,
    `import { copyFile, cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { prepareLibraryPackage } from ${JSON.stringify(path.join(sdkRoot, 'src/package-library.ts'))};
import { LIBRARY_PREPARED_PREFIX } from ${JSON.stringify(path.join(sdkRoot, 'src/package-library-prepared-cache.ts'))};

const [currentSdk, relabelledSdk, cacheRoot, currentOut, syntheticOut, reportFile] = process.argv.slice(2);
const preparedEntries = async () =>
  (await readdir(cacheRoot)).filter((name) => name.startsWith(LIBRARY_PREPARED_PREFIX)).sort();

const current = await prepareLibraryPackage(currentSdk, 'stitchdevkit', { libraryCacheRoot: cacheRoot });
try {
  await mkdir(currentOut, { recursive: true });
  await copyFile(path.join(current.root, 'package.json'), path.join(currentOut, 'package.json'));
  await cp(path.join(current.root, 'lib'), path.join(currentOut, 'lib'), { recursive: true });
} finally {
  await current.release();
}
const afterFirst = await preparedEntries();

const synthetic = await prepareLibraryPackage(relabelledSdk, 'stitchdevkit', { libraryCacheRoot: cacheRoot });
try {
  await mkdir(syntheticOut, { recursive: true });
  await copyFile(path.join(synthetic.root, 'package.json'), path.join(syntheticOut, 'package.json'));
  await cp(path.join(synthetic.root, 'lib'), path.join(syntheticOut, 'lib'), { recursive: true });
} finally {
  await synthetic.release();
}
const afterSecond = await preparedEntries();

await writeFile(reportFile, JSON.stringify({ afterFirst, afterSecond }));
`,
  );

  const run = await runProcess(
    [
      'bun',
      runner,
      sdkRoot,
      syntheticSdk,
      cacheRoot,
      currentOut,
      syntheticOut,
      reportFile,
    ],
    root,
    { timeoutMs: 120_000 },
  );
  expect(run.exitCode, run.stderr).toBe(0);

  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  if (runCache === null) expect(report.afterFirst).toHaveLength(1);
  else expect(report.afterFirst.length).toBeGreaterThanOrEqual(1);
  expect(report.afterSecond).toEqual(report.afterFirst);

  const currentManifest = JSON.parse(
    await readFile(path.join(currentOut, 'package.json'), 'utf8'),
  );
  const syntheticManifestText = await readFile(
    path.join(syntheticOut, 'package.json'),
    'utf8',
  );
  const syntheticManifest = JSON.parse(syntheticManifestText);
  expect(currentManifest.version).toBe(currentAuthor.version);
  expect(syntheticManifest.version).toBe(syntheticVersion);
  expect(syntheticManifest.devkitRuntimeGraph).toEqual(
    currentManifest.devkitRuntimeGraph,
  );
  expect(syntheticManifest.devkitRuntimeGraph?.schema).toBe('devkit-runtime-graph/v1');
  expect(syntheticManifestText).toBe(
    `${JSON.stringify(
      packedPackageMetadata(syntheticAuthor, {
        runtimeGraph: currentManifest.devkitRuntimeGraph,
      }),
      null,
      2,
    )}\n`,
  );

  const currentUpdater = await readFile(
    path.join(currentOut, 'lib/entrypoints/update.js'),
    'utf8',
  );
  const syntheticUpdater = await readFile(
    path.join(syntheticOut, 'lib/entrypoints/update.js'),
    'utf8',
  );
  expect(syntheticUpdater).toBe(currentUpdater);
  const manifestImports = [
    ...syntheticUpdater.matchAll(
      /from\s*["']\.\.\/\.\.\/package\.json["']\s*with\s*\{\s*type\s*:\s*["']json["']\s*\}/g,
    ),
  ];
  expect(manifestImports.length).toBeGreaterThanOrEqual(2);
  expect(syntheticUpdater).not.toContain(currentAuthor.version);
  expect(syntheticUpdater).not.toContain(syntheticVersion);

  const updaterPath = path.join(syntheticOut, 'lib/entrypoints/update.js');
  const runtimeOk = await runProcess(
    ['bun', '--no-install', updaterPath, '--invalid-bootstrap-control'],
    root,
  );
  expect(runtimeOk.exitCode).toBe(1);
  expect(runtimeOk.stderr).toContain('Usage: devkit-update');

  // Negative control: removing package.json breaks the updater's external JSON import at runtime.
  await rm(path.join(syntheticOut, 'package.json'));
  const runtimeMissingManifest = await runProcess(
    ['bun', '--no-install', updaterPath, '--invalid-bootstrap-control'],
    root,
  );
  expect(runtimeMissingManifest.exitCode).not.toBe(0);
  expect(runtimeMissingManifest.stderr).not.toContain('Usage: devkit-update');
  expect(runtimeMissingManifest.stderr).toContain('../../package.json');
}, 120_000);
