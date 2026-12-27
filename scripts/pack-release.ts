import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import {
  buildPackageArtifact,
  PackageArtifactManifestSchema,
  verifyPackageArtifact,
} from '../packages/sdk/src/package-artifact.ts';
import {
  DEVKIT_PACKAGE_NAME,
  DevKitPackageNameSchema,
} from '../packages/sdk/src/package-identity.ts';
import { assertPackedPackageContract } from '../packages/sdk/src/packed-package.ts';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';
import type { SuitePackage } from '../packages/sdk/src/suite.ts';
import { discoverWorkspacePackages } from './package-contract.ts';
import { createSuiteManifest, writeSuiteManifest } from './suite-manifest.ts';

/** A read-only git query over the DevKit repository: a status listing or one object name. */
async function gitText(args: string[], root: string): Promise<string> {
  const outcome = await runFiniteCommand({
    argv: ['git', ...args],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4 * 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  requireExitZero(outcome, `git ${args.join(' ')}`);
  return commandText(outcome, 'stdout', { trim: true });
}

const RootPackageSchema = z.object({
  version: ReleaseVersionSchema,
  workspaces: z.tuple([z.literal('packages/*')]),
  devDependencies: z.object({ stitchkit: ReleaseVersionSchema }),
});

/**
 * Pack the release suite of the DevKit checkout at `root`. `libraryCacheRoot` is
 * `buildPackageArtifact`'s: a suite that is released passes null, a test suite packs from the run.
 */
export async function packRelease(input: {
  root: string;
  outputRoot: string;
  expectedTag?: string;
  libraryCacheRoot?: string | null;
}): Promise<{ manifestPath: string; version: string }> {
  const root = path.resolve(input.root);
  const status = await gitText(['status', '--porcelain'], root);
  if (status) throw new Error(`DevKit repository is not clean:\n${status}`);
  const sourceSha = await gitText(['rev-parse', 'HEAD'], root);
  const rootMetadata = RootPackageSchema.parse(
    JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
  );
  const packages = await discoverWorkspacePackages(root);
  const names = packages.map((entry) => entry.metadata.name).sort();
  if (names.length !== 1 || names[0] !== DEVKIT_PACKAGE_NAME) {
    throw new Error(`Workspace package set is invalid: ${names.join(', ')}`);
  }
  const versions = new Set(packages.map((entry) => entry.metadata.version));
  if (versions.size !== 1) throw new Error('DevKit package versions are not lockstep');
  const version = packages[0]?.metadata.version;
  if (!version) throw new Error('DevKit workspace contains no packages');
  if (rootMetadata.version !== version) {
    throw new Error(
      `Root version ${rootMetadata.version ?? 'missing'} differs from ${version}`,
    );
  }
  if (input.expectedTag !== undefined && input.expectedTag !== `v${version}`) {
    throw new Error(`Tag ${input.expectedTag} does not match DevKit version ${version}`);
  }
  if (input.expectedTag !== undefined) {
    const tagSha = await gitText(['rev-parse', `${input.expectedTag}^{}`], root);
    if (tagSha !== sourceSha) {
      throw new Error(`Tag ${input.expectedTag} does not point to DevKit HEAD`);
    }
  }

  await mkdir(input.outputRoot, { recursive: true });
  const existingAssets = await readdir(input.outputRoot);
  if (existingAssets.length > 0) {
    throw new Error(
      `Release output directory is not empty: ${existingAssets.sort().join(', ')}`,
    );
  }
  const suitePackages: SuitePackage[] = [];
  for (const entry of packages) {
    const artifact = await buildPackageArtifact({
      packageRoot: entry.directory,
      outputRoot: input.outputRoot,
      ...(input.libraryCacheRoot === undefined
        ? {}
        : { libraryCacheRoot: input.libraryCacheRoot }),
    });
    const manifest = PackageArtifactManifestSchema.parse(
      await verifyPackageArtifact(artifact.manifestPath),
    );
    if (manifest.sourceSha !== sourceSha) {
      throw new Error(`${manifest.name} artifact source SHA differs from DevKit HEAD`);
    }
    await assertPackedPackageContract({
      archivePath: artifact.archivePath,
      expectedName: entry.metadata.name,
      expectedVersion: version,
      expectedStitchkitVersion: rootMetadata.devDependencies.stitchkit,
    });
    suitePackages.push({
      name: DevKitPackageNameSchema.parse(manifest.name),
      version: manifest.version,
      archive: manifest.archive,
      manifest: path.basename(artifact.manifestPath),
      sha256: await fileSha256(artifact.archivePath),
      manifestSha256: await fileSha256(artifact.manifestPath),
    });
  }
  const suite = createSuiteManifest({ version, sourceSha, packages: suitePackages });
  return {
    manifestPath: await writeSuiteManifest(input.outputRoot, suite),
    version,
  };
}

if (import.meta.main) {
  if (Bun.argv.length > 4) {
    throw new Error('Usage: bun run pack:release [output-directory] [vX.Y.Z]');
  }
  const root = path.resolve(import.meta.dir, '..');
  const outputRoot = path.resolve(root, Bun.argv[2] ?? 'dist/release');
  const expectedTag = Bun.argv[3];
  const result = await packRelease({
    root,
    outputRoot,
    expectedTag,
    libraryCacheRoot: null,
  });
  console.log(`✓ StitchDevKit ${result.version}: ${result.manifestPath}`);
}
