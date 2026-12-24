import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from './fs-presence.ts';
import { type AppIconBuild, embedAppIcon } from './package-app-icon.ts';
import { declaredPackageImports } from './package-declared-imports.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { emitLibrary, libraryEmitKey } from './package-library-emit.ts';
import { libraryBuildCacheRoot } from './package-library-emit-cache.ts';
import {
  libraryPreparedKey,
  prepareLibraryOnce,
} from './package-library-prepared-cache.ts';
import {
  normalizeLibraryFileModes,
  stageLibrarySource,
} from './package-library-source.ts';
import { RuntimeGraphSchema, runtimeGraphDigest } from './package-runtime-graph.ts';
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
  icon: AppIconBuild;
  emitKey?: { key: string; before: Map<string, string> };
}): Promise<string[]> {
  const { packageRoot, staged, metadata } = input;
  await emitLibrary(packageRoot, staged, input.scratch, {
    cacheRoot: input.cacheRoot,
    ...(input.emitKey ? { emitKey: input.emitKey } : {}),
  });
  await embedAppIcon(staged, input.icon);
  const [terminal, helper, updater] = await Promise.all([
    buildTerminalCore(packageRoot, staged),
    buildApplicationRuntimeHelper(packageRoot, staged),
    buildPackedUpdater({ packageRoot, staged }),
  ]);
  await writeFile(
    path.join(staged, 'lib/THIRD_PARTY_NOTICES.txt'),
    [...updater.notices, terminal.notice].join('\n\n'),
  );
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
  return [...terminal.read, ...helper, ...updater.read];
}

const RestoredManifestSchema = z
  .object({
    version: z.string().optional(),
    devkitRuntimeGraph: z.unknown().optional(),
  })
  .loose();

/**
 * Prepared cache entries are keyed without manifest `version` because emitted code, bundled
 * helpers (which import `../../package.json` externally) and the runtime graph do not depend on
 * it. When a warm entry was built for another version, rewrite only `staged/package.json` so the
 * restored tree matches a cold preparation byte-for-byte.
 */
async function alignRestoredManifestVersion(
  staged: string,
  metadata: z.infer<typeof AuthorPackageSchema>,
): Promise<void> {
  const manifestPath = path.join(staged, 'package.json');
  const raw = await readFile(manifestPath, 'utf8').catch((error: unknown) => {
    // tolerates: minimal synthetic unit-test cache fixtures that write only a marker file without package.json.
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return;
  const restored = RestoredManifestSchema.parse(JSON.parse(raw));
  if (restored.version === metadata.version) return;
  const runtimeGraph =
    restored.devkitRuntimeGraph !== undefined
      ? RuntimeGraphSchema.parse(restored.devkitRuntimeGraph)
      : undefined;
  await writeFile(
    manifestPath,
    `${JSON.stringify(
      packedPackageMetadata(metadata, runtimeGraph ? { runtimeGraph } : {}),
      null,
      2,
    )}\n`,
  );
}

/**
 * The package manager installs SDK dependencies; the updater is self-contained.
 *
 * `libraryCacheRoot` is the run's kept library builds (`DEVKIT_LIBRARY_BUILD_CACHE`): its
 * compilations, which `emitLibrary` reads, and its whole preparations
 * (`package-library-prepared-cache.ts`). Absent means what the environment names, null means
 * prepare and compile for real. Every release passes null, and so does a check of the pack's
 * determinism, so it compares two preparations and never one with its copy.
 *
 * `icon` is the picture of the macOS bundle (`AppIconBuild`): a release's unless the caller packs a
 * working tree.
 */
export async function prepareLibraryPackage(
  packageRoot: string,
  name: string,
  options: { libraryCacheRoot?: string | null; icon?: AppIconBuild } = {},
) {
  if (name !== DEVKIT_PACKAGE_NAME) return { root: packageRoot, release: async () => {} };
  const metadata = AuthorPackageSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  const cacheRoot =
    options.libraryCacheRoot !== undefined
      ? options.libraryCacheRoot
      : libraryBuildCacheRoot();
  const icon = options.icon ?? 'release';
  const owner = await acquireRunScratch({ prefix: 'library' });
  const staged = path.join(owner.root, 'package');
  try {
    await stageLibrarySource({ packageRoot, staged, files: metadata.files });
    const complete = (emitKey?: { key: string; before: Map<string, string> }) =>
      completeLibraryPackage({
        packageRoot,
        staged,
        scratch: owner.root,
        metadata,
        cacheRoot,
        icon,
        ...(emitKey ? { emitKey } : {}),
      });
    if (cacheRoot === null) await complete();
    else {
      const emitKey = await libraryEmitKey(packageRoot, staged);
      await prepareLibraryOnce({
        cacheRoot,
        key: await libraryPreparedKey({
          emitKey: emitKey.key,
          staged,
          icon,
        }),
        staged,
        prepare: () => complete(emitKey),
      });
      await alignRestoredManifestVersion(staged, metadata);
    }
    await normalizeLibraryFileModes(staged);
    return { root: staged, release: () => owner.release().then(() => {}) };
  } catch (error) {
    await owner.release();
    throw error;
  }
}
