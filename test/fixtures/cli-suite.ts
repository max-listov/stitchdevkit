import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  fileSha256,
  generateReleaseOriginIdentity,
  promoteReleaseOrigin,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
  stageReleaseOrigin,
} from 'stitchdevkit';

/** Synthetic source identity and test keys; candidate archives retain their original sidecars. */
export async function cliSuiteFixture(root: string, archives: string, version: string) {
  const suiteRoot = path.join(root, 'synthetic-suite');
  await mkdir(suiteRoot);
  const packages = [];
  const sourceSha = 'a'.repeat(40);
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const archive = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
  const archivePath = path.join(suiteRoot, archive);
  await cp(path.join(archives, archive), archivePath);
  const manifest = `${archive}.manifest.json`;
  const sha256 = await fileSha256(archivePath);
  await writeFile(
    path.join(suiteRoot, manifest),
    JSON.stringify({ name, version, sourceSha, archive, sha256 }),
  );
  packages.push({
    name,
    version,
    archive,
    manifest,
    sha256,
    manifestSha256: await fileSha256(path.join(suiteRoot, manifest)),
  });
  const suiteManifestPath = path.join(suiteRoot, `stitchdevkit-${version}.manifest.json`);
  await writeFile(
    suiteManifestPath,
    JSON.stringify(createSuiteManifest({ version, sourceSha, packages })),
  );
  const privateKeyPath = path.join(root, 'fixture-private.pem');
  const trustKeyPath = path.join(root, 'fixture-public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath: trustKeyPath });
  const sourceArchivePath = path.join(root, 'fixture-source.tar.gz');
  await writeFile(sourceArchivePath, 'synthetic fixture source');
  const originRoot = path.join(root, 'fixture-origin');
  const now = Date.now();
  const staged = await stageReleaseOrigin({
    originRoot,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
    producerId: 'cli-test-fixture',
    expiresAt: new Date(now + 3_600_000).toISOString(),
    retentionUntil: new Date(now + 7_200_000).toISOString(),
  });
  await promoteReleaseOrigin({
    originRoot,
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: await readReleaseOriginPublicKey(trustKeyPath),
  });
  return { suiteManifestPath, originRoot, trustKeyPath };
}
