import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../../packages/sdk/src/package-identity.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
} from '../../packages/sdk/src/release-origin-identity.ts';
import { stageReleaseOrigin } from '../../packages/sdk/src/release-origin-publish.ts';
import { createSuiteManifest, type SuitePackage } from '../../packages/sdk/src/suite.ts';
import { temporaryRoots } from './temp-root.ts';

/*
 * A suite of fake package archives, a signing identity and an empty origin, for the tests that
 * stage, promote and read a release origin. The archives are labelled strings, not tarballs: what
 * is proven is how the origin binds bytes to a signed manifest, not what a package contains.
 * The module owns the lifetime of the directories it hands out, so a caller registers nothing.
 */

const tempRoot = temporaryRoots();

export const sourceSha = 'a'.repeat(40);
export const publishedAt = '2026-08-22T00:00:00.000Z';
export const expiresAt = '2027-08-22T00:00:00.000Z';
export const retentionUntil = '2028-08-22T00:00:00.000Z';

export async function releaseOriginFixture(version = '1.2.3') {
  const root = await tempRoot('stitchdevkit-release-origin-');
  const suiteRoot = path.join(root, 'suite');
  const originRoot = path.join(root, 'origin');
  await mkdir(suiteRoot, { recursive: true });
  const packages: SuitePackage[] = [];
  const archive = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
  const archivePath = path.join(suiteRoot, archive);
  await writeFile(archivePath, `archive:${DEVKIT_PACKAGE_NAME}:${version}`);
  const manifest = `${archive}.manifest.json`;
  const manifestPath = path.join(suiteRoot, manifest);
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      name: DEVKIT_PACKAGE_NAME,
      version,
      sourceSha,
      archive,
      sha256: await fileSha256(archivePath),
    })}\n`,
  );
  packages.push({
    name: DEVKIT_PACKAGE_NAME,
    version,
    archive,
    manifest,
    sha256: await fileSha256(archivePath),
    manifestSha256: await fileSha256(manifestPath),
  });
  const suite = createSuiteManifest({ version, sourceSha, packages });
  const suiteManifestPath = path.join(suiteRoot, `stitchdevkit-${version}.manifest.json`);
  await writeFile(suiteManifestPath, `${JSON.stringify(suite, null, 2)}\n`);
  const sourceArchivePath = path.join(root, `stitchdevkit-source-${version}.tar.gz`);
  await writeFile(sourceArchivePath, `source:${sourceSha}`);
  const privateKeyPath = path.join(root, 'identity', 'private.pem');
  const publicKeyPath = path.join(root, 'trust', 'public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
  return {
    root,
    suiteRoot,
    originRoot,
    suite,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
    publicKeyPem: await readReleaseOriginPublicKey(publicKeyPath),
  };
}

/** The fixture's suite staged into its origin under the fixed dates the tests compare against. */
export async function stagedOrigin(
  fixtureValue: Awaited<ReturnType<typeof releaseOriginFixture>>,
) {
  return stageReleaseOrigin({
    originRoot: fixtureValue.originRoot,
    suiteManifestPath: fixtureValue.suiteManifestPath,
    sourceArchivePath: fixtureValue.sourceArchivePath,
    privateKeyPem: fixtureValue.privateKeyPem,
    producerId: 'release-owner',
    publishedAt,
    expiresAt,
    retentionUntil,
  });
}
