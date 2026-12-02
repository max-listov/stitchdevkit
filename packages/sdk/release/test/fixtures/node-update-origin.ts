import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  fileSha256,
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
  stageReleaseOrigin,
  writeConsumerOriginProfile,
} from 'stitchdevkit';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { publishReleaseOriginVersion } from '../../../src/release-origin-publish.ts';
import { updateReleaseOriginChannel } from '../../../test/fixtures/release-origin-channel.ts';

/** The nodes this module hands out are removed after the test that asked for them. */
const tempRoot = temporaryRoots();
const sourceSha = 'a'.repeat(40);

export async function createUpdateNode(installedVersion: string | null) {
  const root = await tempRoot('devkit-surface-update-');
  const targetRoot = path.join(root, 'machine');
  const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
  const libraryRoot = path.join(targetRoot, 'usr/local/lib/stitchdevkit/apps');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(libraryRoot, { recursive: true });
  if (installedVersion !== null) {
    await mkdir(path.join(libraryRoot, installedVersion), { recursive: true });
    await symlink(
      path.join(libraryRoot, installedVersion),
      path.join(libraryRoot, 'current'),
    );
  }
  const privateKeyPath = path.join(root, 'identity/private.pem');
  const publicKeyPath = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
  return {
    root,
    targetRoot,
    stateRoot,
    libraryRoot,
    publicKeyPath,
    originRoot: path.join(root, 'origin'),
    privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
    publicKeyPem: await readReleaseOriginPublicKey(publicKeyPath),
  };
}

export async function offerUpdateRelease(input: {
  root: string;
  originRoot: string;
  privateKeyPem: string;
  publicKeyPem: string;
  version: string;
}): Promise<void> {
  const suiteRoot = path.join(input.root, `suite-${input.version}`);
  await mkdir(suiteRoot, { recursive: true });
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const base = name.replace(/^@/, '').replaceAll('/', '-');
  const archive = `${base}-${input.version}.tgz`;
  const archivePath = path.join(suiteRoot, archive);
  await writeFile(archivePath, `archive:${name}:${input.version}`);
  const packageManifest = `${archive}.manifest.json`;
  const manifestPath = path.join(suiteRoot, packageManifest);
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      name,
      version: input.version,
      sourceSha,
      archive,
      sha256: await fileSha256(archivePath),
    })}\n`,
  );
  packages.push({
    name,
    version: input.version,
    archive,
    manifest: packageManifest,
    sha256: await fileSha256(archivePath),
    manifestSha256: await fileSha256(manifestPath),
  });
  const suite = createSuiteManifest({ version: input.version, sourceSha, packages });
  const suiteManifestPath = path.join(
    suiteRoot,
    `stitchdevkit-${input.version}.manifest.json`,
  );
  await writeFile(suiteManifestPath, `${JSON.stringify(suite, null, 2)}\n`);
  const sourceArchivePath = path.join(input.root, `source-${input.version}.tar.gz`);
  await writeFile(sourceArchivePath, `source:${input.version}`);
  const candidate = await stageReleaseOrigin({
    originRoot: input.originRoot,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: input.privateKeyPem,
    producerId: 'release-owner',
    publishedAt: '2026-08-20T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    retentionUntil: '2099-01-01T00:00:00.000Z',
  });
  const manifest = await publishReleaseOriginVersion({
    originRoot: input.originRoot,
    stagedManifestPath: candidate.stagedManifestPath,
    publicKeyPem: input.publicKeyPem,
  });
  const promoted = await updateReleaseOriginChannel({
    originRoot: input.originRoot,
    publicKeyPem: input.publicKeyPem,
    privateKeyPem: input.privateKeyPem,
    channel: 'stable',
    version: manifest.version,
    releaseDigest: manifest.releaseDigest,
    receiptDigest: 'b'.repeat(64),
    action: 'promote',
    changedAt: '2026-08-20T00:00:00.000Z',
    producerId: 'release-owner',
  });
  if (promoted.status !== 'ok') throw new Error(`Channel refused: ${promoted.status}`);
}

export async function bindUpdateNode(
  machine: Awaited<ReturnType<typeof createUpdateNode>>,
): Promise<void> {
  await writeConsumerOriginProfile({
    originRoot: machine.originRoot,
    publicKeyPath: machine.publicKeyPath,
    platform: 'linux',
    targetRoot: machine.targetRoot,
  });
}

export function updateNodeLocation(
  machine: Awaited<ReturnType<typeof createUpdateNode>>,
): {
  platform: NodeJS.Platform;
  targetRoot: string;
  stateRoot: string;
  libraryRoot: string;
} {
  return {
    platform: 'linux',
    targetRoot: machine.targetRoot,
    stateRoot: machine.stateRoot,
    libraryRoot: machine.libraryRoot,
  };
}
