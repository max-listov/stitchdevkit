import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
  releaseOriginKeyId,
  signReleaseOriginValue,
} from '../../src/release-origin-identity.ts';
import {
  promoteReleaseOrigin,
  stageReleaseOrigin,
} from '../../src/release-origin-publish.ts';
import type { ReleaseBinding } from '../../src/signed-release-record.ts';

const tempRoot = temporaryRoots();

export interface TestOrigin extends ReleaseBinding {
  privateKeyPem: string;
  binding: ReleaseBinding;
}

/**
 * A signing identity and an empty origin the tests own, for a suite on disk to be published into.
 * The fixture's archives are real packed packages; what the origin signs is their digests.
 */
/** An origin with a key of its own; `root` is where a caller that outlives one test keeps it. */
export async function createTestOrigin(
  input: { root?: string } = {},
): Promise<TestOrigin> {
  const root = input.root ?? (await tempRoot('devkit-test-origin-'));
  const privateKeyPath = path.join(root, 'identity', 'private.pem');
  const publicKeyPath = path.join(root, 'trust', 'public.pem');
  await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
  const originRoot = path.join(root, 'origin');
  await mkdir(originRoot, { recursive: true });
  const publicKeyPem = await readReleaseOriginPublicKey(publicKeyPath);
  return {
    originRoot,
    publicKeyPem,
    privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
    binding: { originRoot, publicKeyPem },
  };
}

/** The suite at `suiteManifestPath`, signed and promoted into the origin; the record it signed. */
export async function publishSuite(
  origin: TestOrigin,
  suiteManifestPath: string,
  sourceSha = 'a'.repeat(40),
) {
  const sourceArchivePath = `${path.dirname(suiteManifestPath)}.source.tar.gz`;
  await writeFile(sourceArchivePath, `source:${sourceSha}:${suiteManifestPath}`);
  const staged = await stageReleaseOrigin({
    originRoot: origin.originRoot,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: origin.privateKeyPem,
    producerId: 'release-owner',
    publishedAt: '2026-08-22T00:00:00.000Z',
    expiresAt: '2027-08-22T00:00:00.000Z',
    retentionUntil: '2028-08-22T00:00:00.000Z',
  });
  return await promoteReleaseOrigin({
    originRoot: origin.originRoot,
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: origin.publicKeyPem,
  });
}

/**
 * A signed origin record for a release whose archive is `archive`, without a suite behind it, for
 * the tests whose subject is what a consumer does with the record and not how it was produced.
 */
export function signedTestRecord(
  origin: TestOrigin,
  input: {
    version: string;
    archiveName: string;
    archiveBytes: string | Uint8Array;
    expiresAt?: string;
  },
): Record<string, unknown> {
  const object = (name: string, bytes: string | Uint8Array) => ({
    name,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: Buffer.byteLength(bytes) || 1,
  });
  const content = {
    schemaVersion: 1,
    version: input.version,
    sourceSha: 'a'.repeat(40),
    suiteDigest: createHash('sha256').update(`suite:${input.version}`).digest('hex'),
    publishedAt: '2026-08-22T00:00:00.000Z',
    expiresAt: input.expiresAt ?? '2027-08-22T00:00:00.000Z',
    retentionUntil: '2028-08-22T00:00:00.000Z',
    producer: {
      id: 'release-owner',
      algorithm: 'ed25519',
      keyId: releaseOriginKeyId(origin.publicKeyPem),
    },
    suiteManifest: object(
      `stitchdevkit-${input.version}.manifest.json`,
      'suite-manifest',
    ),
    suiteAssets: [
      object(input.archiveName, input.archiveBytes),
      object(`${input.archiveName}.manifest.json`, 'archive-manifest'),
    ],
    sourceArchive: {
      ...object(`stitchdevkit-source-${input.version}.tar.gz`, 'source'),
      format: 'git-archive-tar.gz',
    },
  };
  const releaseDigest = canonicalDigest(content);
  const signature = signReleaseOriginValue(
    { ...content, releaseDigest },
    origin.privateKeyPem,
  );
  return { ...content, releaseDigest, signature };
}
