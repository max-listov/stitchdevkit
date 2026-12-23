import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWith,
  requireExitZero,
  runFiniteCommand,
  withRunScratch,
} from 'stitchdevkit';
import {
  proveProductInstaller,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { ProductReleaseManifestSchema } from 'stitchkit/products';
import { product } from '../packages/sdk/src/product-entry.ts';
import { assemblePublicRelease, publicReleaseDeclaration } from './publication-guard.ts';

/**
 * Prove DevKit's own installer by the release contract every product of the family installs by:
 * `bun run installer:prove [--json]`. The release is assembled from this tree and left unsigned;
 * the older one it is updated from is the same package under a lower version, because a published
 * release from before the contract has an installer that does not know it.
 */
const OLDER_VERSION = '0.0.1';

async function run(argv: readonly [string, ...string[]], cwd: string): Promise<void> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: ambientEnvironmentWith({}),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  requireExitZero(outcome, argv.join(' '));
}

/** The release in `folder` once more, as `OLDER_VERSION`. */
export async function olderRelease(folder: string, older: string): Promise<void> {
  const manifest = ProductReleaseManifestSchema.parse(
    JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8')),
  );
  const renamed = (name: string) => name.replace(manifest.version, OLDER_VERSION);
  await mkdir(older, { recursive: true });
  for (const { name } of manifest.assets)
    await copyFile(path.join(folder, name), path.join(older, renamed(name)));
  const archive = `stitchdevkit-${OLDER_VERSION}.tgz`;
  const stage = `${older}-package`;
  await mkdir(stage, { recursive: true });
  await run(['tar', '-xzf', path.join(older, archive), '-C', stage], older);
  const file = path.join(stage, 'package/package.json');
  const packaged = await readFile(file, 'utf8');
  await writeFile(
    file,
    packaged.replace(`"version": "${manifest.version}"`, `"version": "${OLDER_VERSION}"`),
  );
  await run(['tar', '-czf', `${archive}.new`, '-C', stage, 'package'], older);
  await rename(path.join(older, `${archive}.new`), path.join(older, archive));
  const bun = manifest.requires.find(({ tool }) => tool === 'bun');
  await sealInstallableRelease({
    folder: older,
    product,
    release: publicReleaseDeclaration({
      version: OLDER_VERSION,
      tarballName: archive,
      builtAt: manifest.builtAt,
      bunVersion: bun?.version ?? Bun.version,
    }),
  });
}

async function proveDevkitInstaller(json: boolean): Promise<boolean> {
  return await withRunScratch({ prefix: 'installer-proof' }, async (scratch) => {
    const { releaseDir } = await assemblePublicRelease({
      repositoryRoot: path.resolve(import.meta.dir, '..'),
      outputRoot: path.join(scratch.root, 'assembled'),
    });
    const older = path.join(scratch.root, 'older');
    await olderRelease(releaseDir, older);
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
