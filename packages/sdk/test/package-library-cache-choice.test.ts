import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { libraryEmitKey } from '../src/package-library-emit.ts';
import { LIBRARY_BUILD_CACHE_ENVIRONMENT } from '../src/package-library-emit-cache.ts';
import {
  LIBRARY_PREPARED_PREFIX,
  libraryPreparedKey,
} from '../src/package-library-prepared-cache.ts';
import { stageLibrarySource } from '../src/package-library-source.ts';
import { linkLibraryCompiler } from './fixtures/library-compiler.ts';

const tempRoot = temporaryRoots();
const sdkRoot = path.resolve(import.meta.dir, '..');

const MANIFEST = {
  name: 'stitchdevkit',
  version: '1.0.0',
  files: ['src'],
  exports: { '.': './src/entry.ts' },
  bin: {},
  entrypoints: {},
};

/**
 * A package under the SDK's name whose real preparation fails at once (its source does not
 * compile), and a cache directory holding a marked preparation under the very key it would be
 * kept under: a caller that takes the cache gets the mark, a caller that prepares for real fails.
 */
async function markedCache(root: string) {
  const packageRoot = path.join(root, 'package');
  await mkdir(path.join(packageRoot, 'src'), { recursive: true });
  await linkLibraryCompiler(root);
  await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify(MANIFEST));
  await writeFile(
    path.join(packageRoot, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true } }),
  );
  await writeFile(
    path.join(packageRoot, 'src/entry.ts'),
    "export const entry: number = 'not a number';\n",
  );
  const staged = path.join(root, 'key-staged');
  await stageLibrarySource({ packageRoot, staged, files: MANIFEST.files });
  const key = await libraryPreparedKey({
    emitKey: (await libraryEmitKey(packageRoot, staged)).key,
    staged,
    icon: 'release',
  });
  const cacheRoot = path.join(root, 'cache');
  const kept = path.join(cacheRoot, `${LIBRARY_PREPARED_PREFIX}${key}`);
  await mkdir(path.join(kept, 'package/types/vendor'), { recursive: true });
  await writeFile(path.join(kept, 'package/types/vendor/entry.d.ts'), '', {
    mode: 0o600,
  });
  await writeFile(path.join(kept, 'package/bin.js'), '', { mode: 0o700 });
  await writeFile(path.join(kept, 'package/marker'), 'kept preparation\n');
  await writeFile(path.join(kept, 'embedded.json'), '{}\n');
  return { packageRoot, cacheRoot };
}

/**
 * Prepare in a process of its own whose environment names `cacheRoot` as the run's kept builds,
 * passing `libraryCacheRoot` as `choice` says: what the preparation's root holds, or its failure.
 */
async function prepareIn(
  root: string,
  input: { packageRoot: string; cacheRoot: string },
  choice: 'absent' | 'explicit' | 'null',
) {
  const script = path.join(root, 'prepare.ts');
  await writeFile(
    script,
    `import { readFile, stat } from 'node:fs/promises';
import { prepareLibraryPackage } from ${JSON.stringify(path.join(sdkRoot, 'src/package-library.ts'))};
const [packageRoot, cacheRoot, choice] = process.argv.slice(2);
const options =
  choice === 'absent' ? {} : { libraryCacheRoot: choice === 'null' ? null : cacheRoot };
const prepared = await prepareLibraryPackage(packageRoot, 'stitchdevkit', options);
process.stdout.write(await readFile(prepared.root + '/marker', 'utf8'));
for (const file of ['types/vendor/entry.d.ts', 'bin.js']) {
  console.log(((await stat(prepared.root + '/' + file)).mode & 0o7777).toString(8));
}
await prepared.release();
`,
  );
  return runProcess(['bun', script, input.packageRoot, input.cacheRoot, choice], root, {
    environmentWith: { [LIBRARY_BUILD_CACHE_ENVIRONMENT]: input.cacheRoot },
  });
}

test('a preparation passed a cache directory takes it, and one passed null never does, whatever its environment names', async () => {
  const root = await tempRoot('library-cache-choice-');
  const marked = await markedCache(root);

  const explicit = await prepareIn(root, marked, 'explicit');
  expect(explicit.exitCode).toBe(0);
  expect(explicit.stdout).toBe('kept preparation\n644\n755');

  /* Absent means what the environment names: the same kept preparation. */
  const absent = await prepareIn(root, marked, 'absent');
  expect(absent.exitCode).toBe(0);
  expect(absent.stdout).toBe('kept preparation\n644\n755');

  /* Null prepares for real: the source does not compile, and the mark is never read. */
  const real = await prepareIn(root, marked, 'null');
  expect(real.exitCode).not.toBe(0);
  expect(real.stdout).not.toContain('kept preparation');
  expect(real.stderr).toContain('Library emit failed: src/entry.ts');
});
