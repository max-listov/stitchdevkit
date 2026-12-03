import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { declaredPackageImports } from './package-declared-imports.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { emitLibrary, libraryEmitKey } from './package-library-emit.ts';
import { libraryBuildCacheRoot } from './package-library-emit-cache.ts';
import {
  libraryPreparedKey,
  prepareLibraryOnce,
} from './package-library-prepared-cache.ts';
import { stageLibrarySource } from './package-library-source.ts';
import { runtimeGraphDigest } from './package-runtime-graph.ts';
import {
  buildApplicationRuntimeHelper,
  buildTerminalCore,
} from './package-runtime-helpers.ts';
import { PACKAGE_IMPORT_INVENTORY } from './package-supply-contract.ts';
import { buildPackedUpdater } from './package-updater.ts';
import { AuthorPackageSchema, packedPackageMetadata } from './packed-package-metadata.ts';
import { acquireRunScratch } from './run-scratch.ts';

/**
 * Everything after staging: the compilation, the bundled helpers, the import inventory, the
 * manifest. Returns every file the bundled helpers were built from.
 */
async function completeLibraryPackage(input: {
  packageRoot: string;
  staged: string;
  scratch: string;
  metadata: z.infer<typeof AuthorPackageSchema>;
  cacheRoot: string | null;
}): Promise<string[]> {
  const { packageRoot, staged, metadata } = input;
  await emitLibrary(packageRoot, staged, input.scratch, { cacheRoot: input.cacheRoot });
  const terminal = await buildTerminalCore(packageRoot, staged);
  const helper = await buildApplicationRuntimeHelper(packageRoot, staged);
  const updater = await buildPackedUpdater({
    packageRoot,
    staged,
    additionalNotices: [terminal.notice],
  });
  await writeFile(
    path.join(staged, PACKAGE_IMPORT_INVENTORY),
    `${JSON.stringify(await declaredPackageImports(staged, metadata), null, 2)}\n`,
  );
  const runtimeGraph = await runtimeGraphDigest({
    staged,
    dependencies: {
      ...metadata.dependencies,
      ...metadata.optionalDependencies,
      ...metadata.peerDependencies,
    },
  });
  await writeFile(
    path.join(staged, 'package.json'),
    `${JSON.stringify(packedPackageMetadata(metadata, { runtimeGraph }), null, 2)}\n`,
  );
  return [...terminal.read, ...helper, ...updater];
}

/**
 * The package manager installs SDK dependencies; the updater is self-contained.
 *
 * `libraryCacheRoot` is the run's kept library builds (`DEVKIT_LIBRARY_BUILD_CACHE`): its
 * compilations, which `emitLibrary` reads, and its whole preparations
 * (`package-library-prepared-cache.ts`). Absent means what the environment names, null means
 * prepare and compile for real. Every release passes null, and so does a check of the pack's
 * determinism, so it compares two preparations and never one with its copy.
 */
export async function prepareLibraryPackage(
  packageRoot: string,
  name: string,
  options: { libraryCacheRoot?: string | null } = {},
) {
  if (name !== DEVKIT_PACKAGE_NAME) return { root: packageRoot, release: async () => {} };
  const metadata = AuthorPackageSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  const cacheRoot =
    options.libraryCacheRoot !== undefined
      ? options.libraryCacheRoot
      : libraryBuildCacheRoot();
  const owner = await acquireRunScratch({ prefix: 'library' });
  const staged = path.join(owner.root, 'package');
  try {
    await stageLibrarySource({ packageRoot, staged, files: metadata.files });
    const complete = () =>
      completeLibraryPackage({
        packageRoot,
        staged,
        scratch: owner.root,
        metadata,
        cacheRoot,
      });
    if (cacheRoot === null) await complete();
    else
      await prepareLibraryOnce({
        cacheRoot,
        key: await libraryPreparedKey({
          emitKey: (await libraryEmitKey(packageRoot, staged)).key,
          staged,
        }),
        staged,
        prepare: complete,
      });
    return { root: staged, release: () => owner.release().then(() => {}) };
  } catch (error) {
    await owner.release();
    throw error;
  }
}
