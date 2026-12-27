import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { prepareLibraryPackage } from '../packages/sdk/src/package-library.ts';
import { copyLibraryTree } from '../packages/sdk/src/package-library-files.ts';
import {
  renderWorkspaceThirdPartyNotices,
  THIRD_PARTY_NOTICES_FILE,
} from './dependency-inventory.ts';
import { githubRepositoryFromUrl } from './publication-release-verification.ts';

/*
 * The public npm package: the manifest it is published under, the rules a source and a staged
 * manifest are held to, and the staging of the package directory from the source tree.
 */

/** Canonical public metadata applied only inside the assembled `dist/npm-package/` directory. */
export const PUBLIC_PACKAGE_METADATA = {
  description:
    'Quality policy, exact-SHA release engine and shared node admission toolkit for Bun and TypeScript projects',
  license: 'MIT',
  author: 'Max Listov',
  repository: {
    type: 'git',
    url: 'https://github.com/max-listov/stitchdevkit.git',
  },
  homepage: 'https://github.com/max-listov/stitchdevkit#readme',
  bugs: {
    url: 'https://github.com/max-listov/stitchdevkit/issues',
  },
  keywords: [
    'stitchdevkit',
    'devkit',
    'quality',
    'biome',
    'release',
    'systemd',
    'bun',
    'typescript',
    'stitch',
  ],
  publishConfig: {
    access: 'public',
  },
};

const SourceManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  private: z.boolean().optional(),
});

const PublicManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  private: z.boolean().optional(),
  license: z.string().min(1),
  author: z.string().min(1),
  description: z.string().min(1),
  repository: z.object({ type: z.literal('git'), url: z.url() }),
  publishConfig: z.object({ access: z.literal('public') }),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

/** Verify all source manifests keep `private: true` so accidental `npm publish` from source fails with `EPRIVATE`. */
export async function assertSourceManifestsPrivate(
  repositoryRoot: string,
): Promise<void> {
  const root = path.resolve(repositoryRoot);
  for (const relative of ['package.json', 'packages/sdk/package.json']) {
    const manifest = SourceManifestSchema.parse(
      JSON.parse(await readFile(path.join(root, relative), 'utf8')),
    );
    if (manifest.private !== true) {
      throw new Error(
        `publication-guard-source-not-private: ${relative} must declare private: true`,
      );
    }
  }
}

/** Verify the staged publishable package manifest under `dist/` meets public publication rules. */
export async function assertPublishableManifest(
  packageDir: string,
): Promise<z.infer<typeof PublicManifestSchema>> {
  const raw = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  const manifest = PublicManifestSchema.parse(raw);
  if (manifest.private === true) {
    throw new Error('publication-guard-staged-still-private');
  }
  if (manifest.author.includes('@')) {
    throw new Error('publication-guard-author-contains-email');
  }
  for (const section of [
    manifest.dependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ]) {
    for (const [dep, spec] of Object.entries(section ?? {})) {
      if (spec.startsWith('workspace:') || spec.startsWith('file:')) {
        throw new Error(`publication-guard-non-registry-specifier: ${dep}@${spec}`);
      }
    }
  }
  return manifest;
}

/** Whether a path is a regular file; a path that is not there is not one. */
export async function isRegularFile(filePath: string): Promise<boolean> {
  return await lstat(filePath).then(
    (info) => info.isFile(),
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
}

/**
 * Assemble a clean, publishable npm package directory in `outputDir` without touching source
 * manifests. `libraryCacheRoot` is `prepareLibraryPackage`'s: null prepares and compiles the
 * library for real.
 */
export async function stagePublicNpmPackage(input: {
  repositoryRoot: string;
  outputDir: string;
  libraryCacheRoot?: string | null;
}): Promise<{
  packageDir: string;
  version: string;
  name: string;
  repository: string;
  noticesContent: string;
}> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const outputDir = path.resolve(input.outputDir);
  await assertSourceManifestsPrivate(repositoryRoot);

  const packageRoot = path.join(repositoryRoot, 'packages/sdk');
  const prepared = await prepareLibraryPackage(
    packageRoot,
    'stitchdevkit',
    input.libraryCacheRoot === undefined
      ? {}
      : { libraryCacheRoot: input.libraryCacheRoot },
  );
  try {
    await rm(outputDir, { recursive: true, force: true });
    await mkdir(path.dirname(outputDir), { recursive: true });
    try {
      await rename(prepared.root, outputDir);
    } catch (error: unknown) {
      // tolerates: scratch root and outputDir live on different filesystems; fall back to batched tree copy.
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'EXDEV'
      ) {
        await copyLibraryTree(prepared.root, outputDir);
      } else {
        throw error;
      }
    }
  } finally {
    await prepared.release();
  }

  for (const file of ['LICENSE', 'llms.txt']) {
    const source = path.join(repositoryRoot, file);
    if (await isRegularFile(source)) await copyFile(source, path.join(outputDir, file));
  }
  const notices = await renderWorkspaceThirdPartyNotices(repositoryRoot);
  await writeFile(path.join(outputDir, THIRD_PARTY_NOTICES_FILE), notices.content);

  const stagedManifestPath = path.join(outputDir, 'package.json');
  const staged = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(await readFile(stagedManifestPath, 'utf8')));
  const { private: _private, ...withoutPrivate } = staged;
  const existingFiles = Array.isArray(withoutPrivate.files)
    ? withoutPrivate.files.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const nextFiles = [
    ...new Set([...existingFiles, 'LICENSE', 'llms.txt', THIRD_PARTY_NOTICES_FILE]),
  ];
  const publicManifest = {
    ...withoutPrivate,
    ...PUBLIC_PACKAGE_METADATA,
    files: nextFiles,
  };
  await writeFile(stagedManifestPath, `${JSON.stringify(publicManifest, null, 2)}\n`);
  const verified = await assertPublishableManifest(outputDir);
  return {
    packageDir: outputDir,
    version: verified.version,
    name: verified.name,
    repository: githubRepositoryFromUrl(verified.repository.url),
    noticesContent: notices.content,
  };
}
