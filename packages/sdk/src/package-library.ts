import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { declaredPackageImports } from './package-declared-imports.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { emitLibrary } from './package-library-emit.ts';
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

/** The package manager installs SDK dependencies; the updater is self-contained. */
export async function prepareLibraryPackage(packageRoot: string, name: string) {
  if (name !== DEVKIT_PACKAGE_NAME) return { root: packageRoot, release: async () => {} };
  const metadata = AuthorPackageSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  const owner = await acquireRunScratch({ prefix: 'library' });
  const staged = path.join(owner.root, 'package');
  try {
    await stageLibrarySource({ packageRoot, staged, files: metadata.files });
    await emitLibrary(packageRoot, staged, owner.root);
    const terminalNotice = await buildTerminalCore(packageRoot, staged);
    await buildApplicationRuntimeHelper(packageRoot, staged);
    await buildPackedUpdater({
      packageRoot,
      staged,
      additionalNotices: [terminalNotice],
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
    return { root: staged, release: () => owner.release().then(() => {}) };
  } catch (error) {
    await owner.release();
    throw error;
  }
}
