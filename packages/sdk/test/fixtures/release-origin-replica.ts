import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  fileSha256,
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
  stageReleaseOrigin,
} from '../../src/index.ts';
import { publishReleaseOriginVersion } from '../../src/release-origin-publish.ts';
import { updateReleaseOriginChannel } from './release-origin-channel.ts';

/** The replicas this module hands out are removed after the test that asked for them. */
const tempRoot = temporaryRoots();
const sourceSha = 'a'.repeat(40);

export async function identity() {
  const root = await tempRoot('devkit-replica-');
  const privateKeyPath = path.join(root, 'identity/private.pem');
  const publicKeyPath = path.join(root, 'trust/public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
  return {
    root,
    privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
    publicKeyPem: await readReleaseOriginPublicKey(publicKeyPath),
  };
}

/** Publish a made-up suite of one version into `originRoot` and put it at the head of `stable`. */
export async function publish(input: {
  root: string;
  originRoot: string;
  privateKeyPem: string;
  publicKeyPem: string;
  version: string;
  changedAt: string;
}): Promise<void> {
  const suiteRoot = path.join(input.root, `suite-${input.version}`);
  await mkdir(suiteRoot, { recursive: true });
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const base = name.replace(/^@/, '').replaceAll('/', '-');
  const archive = `${base}-${input.version}.tgz`;
  const archivePath = path.join(suiteRoot, archive);
  await writeFile(archivePath, `archive:${name}:${input.version}`);
  const manifest = `${archive}.manifest.json`;
  const manifestPath = path.join(suiteRoot, manifest);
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
    manifest,
    sha256: await fileSha256(archivePath),
    manifestSha256: await fileSha256(manifestPath),
  });
  const suite = createSuiteManifest({ version: input.version, sourceSha, packages });
  const suiteManifestPath = path.join(
    suiteRoot,
    `stitchdevkit-${input.version}.manifest.json`,
  );
  await writeFile(suiteManifestPath, `${JSON.stringify(suite, null, 2)}\n`);
  await publishSuite({ ...input, suiteManifestPath });
}

/**
 * Publish an existing suite into `originRoot` and put it at the head of `stable`.
 *
 * `root` is where the source archive the origin keeps beside the suite is written.
 */
export async function publishSuite(input: {
  root: string;
  originRoot: string;
  suiteManifestPath: string;
  privateKeyPem: string;
  publicKeyPem: string;
  version: string;
  changedAt: string;
}): Promise<void> {
  /* Outside the suite directory: the suite verifier refuses an unrelated file beside it. */
  const sourceArchivePath = path.join(input.root, `source-${input.version}.tar.gz`);
  await writeFile(sourceArchivePath, `source:${input.version}`);
  const candidate = await stageReleaseOrigin({
    originRoot: input.originRoot,
    suiteManifestPath: input.suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: input.privateKeyPem,
    producerId: 'release-owner',
    publishedAt: input.changedAt,
    expiresAt: '2099-01-01T00:00:00.000Z',
    retentionUntil: '2099-01-01T00:00:00.000Z',
  });
  /*
   * The canonical transaction publishes the version and then moves the channel;
   * `promoteReleaseOrigin` writes a manifest into the channel head instead of a
   * signed statement, which the channel updater then refuses to read.
   */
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
    changedAt: input.changedAt,
    producerId: 'release-owner',
  });
  if (promoted.status !== 'ok') throw new Error(`Channel refused: ${promoted.status}`);
}
