import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  proveProductInstaller,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { PRODUCT_RELEASE_FILES, ProductReleaseManifestSchema } from 'stitchkit/products';
import { product } from '../packages/sdk/src/product-entry.ts';
import { withRunScratch } from '../packages/sdk/src/run-scratch.ts';
import { assemblePublicRelease, publicReleaseDeclaration } from './publication-guard.ts';
import {
  devkitInstaller,
  installedSystemHere,
  packInstalledProgram,
} from './release/installed-program.ts';

/**
 * Prove DevKit's own installer by the release contract every product of the family installs by:
 * `bun run installer:prove [--json]`. The release is assembled from this tree and left unsigned;
 * the older one it is updated from is the same package under a lower version, because a published
 * release from before the contract has an installer that does not know it.
 */
const OLDER_VERSION = '0.0.1';

/**
 * The release in `folder` once more, as `OLDER_VERSION`: the program of this computer compiled again from the same
 * built package with that version in its manifest, and the other files under their new names.
 */
export async function olderRelease(input: {
  readonly repositoryRoot: string;
  /** The release, and the built package it was made of. */
  readonly folder: string;
  readonly packageDir: string;
  readonly older: string;
  readonly workRoot: string;
}): Promise<void> {
  const { folder, older, workRoot } = input;
  const manifest = ProductReleaseManifestSchema.parse(
    JSON.parse(await readFile(path.join(folder, PRODUCT_RELEASE_FILES.manifest), 'utf8')),
  );
  const packageDir = path.join(workRoot, 'older-package');
  await mkdir(older, { recursive: true });
  await cp(input.packageDir, packageDir, { recursive: true });
  const described = path.join(packageDir, 'package.json');
  await writeFile(
    described,
    (await readFile(described, 'utf8')).replace(
      `"version": "${manifest.version}"`,
      `"version": "${OLDER_VERSION}"`,
    ),
  );
  await Promise.all([
    packInstalledProgram({
      repositoryRoot: input.repositoryRoot,
      packageDir,
      releaseDir: older,
      workRoot: path.join(workRoot, 'older-program'),
      version: OLDER_VERSION,
      builtAt: manifest.builtAt,
      systems: [installedSystemHere()],
    }),
    ...manifest.assets
      .filter(({ kind }) => kind !== 'archive')
      .map(({ name }) =>
        copyFile(
          path.join(folder, name),
          path.join(older, name.replace(manifest.version, OLDER_VERSION)),
        ),
      ),
  ]);
  await sealInstallableRelease({
    folder: older,
    installer: devkitInstaller(),
    partial: true,
    release: publicReleaseDeclaration({
      version: OLDER_VERSION,
      tarballName: `stitchdevkit-${OLDER_VERSION}.tgz`,
      builtAt: manifest.builtAt,
    }),
  });
}

async function proveDevkitInstaller(json: boolean): Promise<boolean> {
  return await withRunScratch({ prefix: 'installer-proof' }, async (scratch) => {
    const repositoryRoot = path.resolve(import.meta.dir, '..');
    const outputRoot = path.join(scratch.root, 'assembled');
    const { releaseDir, packageDir } = await assemblePublicRelease({
      repositoryRoot,
      outputRoot,
    });
    const older = path.join(scratch.root, 'older');
    await olderRelease({
      repositoryRoot,
      folder: releaseDir,
      packageDir,
      older,
      workRoot: scratch.root,
    });
    const proof = await proveProductInstaller({
      product,
      folder: releaseDir,
      olderFolder: older,
      onCheck: ({ id, outcome, detail, milliseconds }) =>
        console.error(
          `${outcome} ${id} (${(milliseconds / 1000).toFixed(1)}s): ${detail}`,
        ),
    });
    if (json) console.log(JSON.stringify(proof));
    return proof.ok;
  });
}

if (import.meta.main) {
  const proved = await proveDevkitInstaller(Bun.argv.includes('--json'));
  console.error(proved ? '✓ the installer follows the release contract' : '✗ NOT proved');
  if (!proved) process.exit(1);
}
