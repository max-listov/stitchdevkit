import { expect, test } from 'bun:test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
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
import { prepareMirrorSuite } from '../scripts/release-mirror-source.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

async function publishedSuite() {
  const root = await tempRoot('devkit-mirror-source-');
  const scratch = path.join(root, 'assets', 'suite');
  await mkdir(scratch, { recursive: true });
  const version = '1.2.3';
  const sourceSha = 'a'.repeat(40);
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const archive = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
  const packageManifest = `${archive}.manifest.json`;
  await writeFile(path.join(scratch, archive), `archive:${name}:${version}`);
  const sha256 = await fileSha256(path.join(scratch, archive));
  await writeFile(
    path.join(scratch, packageManifest),
    JSON.stringify({ name, version, sourceSha, archive, sha256 }),
  );
  packages.push({
    name,
    version,
    archive,
    manifest: packageManifest,
    sha256,
    manifestSha256: await fileSha256(path.join(scratch, packageManifest)),
  });
  const suite = createSuiteManifest({ version, sourceSha, packages });
  const suiteManifestPath = path.join(scratch, `stitchdevkit-${version}.manifest.json`);
  await writeFile(suiteManifestPath, JSON.stringify(suite));
  const sourceArchivePath = path.join(root, 'source.tar.gz');
  await writeFile(sourceArchivePath, `source:${sourceSha}`);
  const privateKeyPath = path.join(root, 'private.pem');
  const publicKeyPath = path.join(root, 'public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
  const publicKeyPem = await readReleaseOriginPublicKey(publicKeyPath);
  const originRoot = path.join(root, 'origin');
  const candidate = await stageReleaseOrigin({
    originRoot,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
    producerId: 'release-owner',
    publishedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    retentionUntil: new Date(Date.now() + 172_800_000).toISOString(),
  });
  const manifest = await promoteReleaseOrigin({
    originRoot,
    stagedManifestPath: candidate.stagedManifestPath,
    publicKeyPem,
  });
  await rm(path.join(root, 'assets'), { recursive: true });
  return {
    originRoot,
    publicKeyPem,
    version,
    suiteDigest: suite.suiteDigest,
    releaseDigest: manifest.releaseDigest,
    destination: path.join(root, 'mirror-suite'),
  };
}

test('mirror recovers the signed suite after transaction assets and previous attempt are reclaimed', async () => {
  const input = await publishedSuite();
  const first = await prepareMirrorSuite(input);
  expect(first.suite.suiteDigest).toBe(input.suiteDigest);
  expect(first.suite.packages.map((entry) => entry.name)).toEqual(['stitchdevkit']);
  expect((await readdir(input.destination)).sort()).toEqual([
    'stitchdevkit-1.2.3.manifest.json',
    'stitchdevkit-1.2.3.tgz',
    'stitchdevkit-1.2.3.tgz.manifest.json',
  ]);
  await rm(input.destination, { recursive: true });
  const retry = await prepareMirrorSuite(input);
  expect(retry.suite).toEqual(first.suite);
});

test('mirror refuses a receipt for a different release even when the suite matches', async () => {
  const input = await publishedSuite();
  await expect(
    prepareMirrorSuite({ ...input, releaseDigest: '0'.repeat(64) }),
  ).rejects.toThrow('disagrees with the signed receipt');
  expect(
    await Bun.file(
      path.join(input.destination, 'stitchdevkit-1.2.3.manifest.json'),
    ).exists(),
  ).toBe(false);
});

test('mirror cannot substitute the current channel for the requested version or suite', async () => {
  const input = await publishedSuite();
  await expect(prepareMirrorSuite({ ...input, version: '1.2.4' })).rejects.toThrow(
    'not-found',
  );
  await expect(
    prepareMirrorSuite({ ...input, suiteDigest: '0'.repeat(64) }),
  ).rejects.toThrow('digest-mismatch');
});
