import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../src/package-identity.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
} from '../src/release-origin-identity.ts';
import {
  publishReleaseOriginVersion,
  stageReleaseOrigin,
} from '../src/release-origin-publish.ts';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import { createSuiteManifest, type SuitePackage } from '../src/suite.ts';
import { updateReleaseOriginChannel } from './fixtures/release-origin-channel.ts';

const tempRoot = temporaryRoots();
const sourceSha = 'a'.repeat(40);
const publishedAt = '2026-08-22T00:00:00.000Z';
const expiresAt = '2027-08-22T00:00:00.000Z';
const retentionUntil = '2028-08-22T00:00:00.000Z';
const now = new Date('2026-08-23T00:00:00.000Z');

async function origin(version = '1.2.3') {
  const root = await tempRoot('devkit-origin-chain-');
  const suiteRoot = path.join(root, 'suite');
  const originRoot = path.join(root, 'origin');
  await mkdir(suiteRoot, { recursive: true });
  const packages: SuitePackage[] = [];
  const archive = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
  const archivePath = path.join(suiteRoot, archive);
  await writeFile(archivePath, `archive:${DEVKIT_PACKAGE_NAME}:${version}`);
  const packageManifest = `${archive}.manifest.json`;
  const manifestPath = path.join(suiteRoot, packageManifest);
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
    manifest: packageManifest,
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
  const privateKeyPem = await readReleaseOriginPrivateKey(privateKeyPath);
  const publicKeyPem = await readReleaseOriginPublicKey(publicKeyPath);
  const candidate = await stageReleaseOrigin({
    originRoot,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem,
    producerId: 'release-owner',
    publishedAt,
    expiresAt,
    retentionUntil,
  });
  const manifest = await publishReleaseOriginVersion({
    originRoot,
    stagedManifestPath: candidate.stagedManifestPath,
    publicKeyPem,
  });
  const revise = async (receiptDigest: string, changedAt: string) =>
    updateReleaseOriginChannel({
      originRoot,
      publicKeyPem,
      privateKeyPem,
      channel: 'stable',
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      receiptDigest,
      action: 'promote',
      changedAt,
      producerId: 'release-owner',
    });
  await revise('b'.repeat(64), publishedAt);
  return { originRoot, publicKeyPem, privateKeyPem, manifest, revise };
}

function revisionFile(originRoot: string, revision: number): string {
  return path.join(
    originRoot,
    'channels',
    'stable',
    'revisions',
    `${revision.toString().padStart(12, '0')}.json`,
  );
}

const read = (value: { originRoot: string; publicKeyPem: string }) =>
  readReleaseOrigin({
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
    now,
  });

describe('a channel history proved once and then extended', () => {
  test('the first read walks the whole chain and says from where', async () => {
    const value = await origin();
    await value.revise('e'.repeat(64), '2026-08-22T00:10:00.000Z');
    await value.revise('c'.repeat(64), '2026-08-22T00:20:00.000Z');
    const first = await read(value);
    expect(first).toMatchObject({ status: 'ok', historyVerifiedFrom: 1 });
    if (first.status !== 'ok') throw new Error('expected ok');
    expect(first.channel?.revision).toBe(3);
  });

  test('a second read of the same head verifies nothing new, and the answer proves it', async () => {
    const value = await origin();
    await value.revise('e'.repeat(64), '2026-08-22T00:10:00.000Z');
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 1 });
    /*
     * The count is the evidence, not the clock: `3` on a chain of two means the
     * walk began past the head and had nothing to verify. A timing assertion
     * would pass on a fast machine that redid the whole walk.
     */
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 3 });
  });

  test('a new revision is verified, and only it', async () => {
    const value = await origin();
    await value.revise('e'.repeat(64), '2026-08-22T00:10:00.000Z');
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 1 });
    await value.revise('c'.repeat(64), '2026-08-22T00:20:00.000Z');
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 3 });
  });

  test('a historical statement broken before the first read is refused', async () => {
    const value = await origin();
    await value.revise('e'.repeat(64), '2026-08-22T00:10:00.000Z');
    await value.revise('c'.repeat(64), '2026-08-22T00:20:00.000Z');
    const target = revisionFile(value.originRoot, 2);
    const statement = JSON.parse(await readFile(target, 'utf8'));
    statement.receiptDigest = 'd'.repeat(64);
    await writeFile(target, `${JSON.stringify(statement)}\n`);
    expect(await read(value)).toMatchObject({ status: 'corrupt-manifest' });
  });

  test('a historical statement broken AFTER the chain was proved is not noticed by this process', async () => {
    /*
     * This is the exact guarantee the memo gives up, asserted rather than
     * described, so that nobody discovers it by accident. Verified once per
     * process and extended afterwards is not the same as verified on every read;
     * the process that restarts earns the full proof again.
     */
    const value = await origin();
    await value.revise('e'.repeat(64), '2026-08-22T00:10:00.000Z');
    await value.revise('c'.repeat(64), '2026-08-22T00:20:00.000Z');
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 1 });
    const target = revisionFile(value.originRoot, 2);
    const statement = JSON.parse(await readFile(target, 'utf8'));
    statement.receiptDigest = 'd'.repeat(64);
    await writeFile(target, `${JSON.stringify(statement)}\n`);
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 4 });
  });

  test('a replayed head is refused even after the chain was proved', async () => {
    /*
     * The verified memo preserves this process's observed revision floor.
     * A cold reader needs an owned durable receipt to know that a later head
     * was published; a future suffix alone may come from an interrupted writer.
     */
    const value = await origin();
    await value.revise('e'.repeat(64), '2026-08-22T00:10:00.000Z');
    const head = path.join(value.originRoot, 'channels', 'stable.json');
    const older = await readFile(head, 'utf8');
    await value.revise('c'.repeat(64), '2026-08-22T00:20:00.000Z');
    expect(await read(value)).toMatchObject({ status: 'ok', historyVerifiedFrom: 1 });
    await writeFile(head, older);
    expect(await read(value)).toMatchObject({ status: 'corrupt-manifest' });
  });

  test('a version-pinned read walks no chain and says so', async () => {
    const value = await origin();
    const outcome = await readReleaseOrigin({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      version: value.manifest.version,
      now,
    });
    expect(outcome).toMatchObject({ status: 'ok', historyVerifiedFrom: null });
  });
});
