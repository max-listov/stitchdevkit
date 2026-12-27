import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../../packages/sdk/src/package-identity.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
} from '../../packages/sdk/src/release-origin-identity.ts';
import {
  promoteReleaseOrigin,
  stageReleaseOrigin,
} from '../../packages/sdk/src/release-origin-publish.ts';
import { createSuiteManifest, type SuitePackage } from '../../packages/sdk/src/suite.ts';

/** Synthetic source identity and test keys; candidate archives retain their original sidecars. */
export async function cliSuiteFixture(root: string, archives: string, version: string) {
  const suiteRoot = path.join(root, 'synthetic-suite');
  await mkdir(suiteRoot);
  const packages: SuitePackage[] = [];
  const sourceSha = 'a'.repeat(40);
  const archive = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
  const archivePath = path.join(suiteRoot, archive);
  await cp(path.join(archives, archive), archivePath);
  const manifest = `${archive}.manifest.json`;
  const sha256 = await fileSha256(archivePath);
  await writeFile(
    path.join(suiteRoot, manifest),
    JSON.stringify({ name: DEVKIT_PACKAGE_NAME, version, sourceSha, archive, sha256 }),
  );
  packages.push({
    name: DEVKIT_PACKAGE_NAME,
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
