import { describe, expect, test } from 'bun:test';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  expiresAt,
  publishedAt,
  releaseOriginFixture,
  retentionUntil,
  sourceSha,
  stagedOrigin,
} from '../../../test/fixtures/release-origin-suite.ts';
import { fetchSuite, resolveLatestOriginSuiteTag } from '../src/consumer-update/fetch.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPublicKey,
} from '../src/release-origin-identity.ts';
import { materializeReleaseOriginSource } from '../src/release-origin-materialize.ts';
import {
  promoteReleaseOrigin,
  publishReleaseOriginVersion,
  revokeReleaseOrigin,
  stageReleaseOrigin,
} from '../src/release-origin-publish.ts';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import { originReleaseManifestPath } from '../src/release-origin-storage.ts';
import { verifyDevKitSuite } from '../src/suite.ts';
import { withFileFence } from './fixtures/file-fence.ts';
import { updateReleaseOriginChannel } from './fixtures/release-origin-channel.ts';

describe('signed filesystem release origin', () => {
  test('keeps staging invisible and atomically materializes promoted suite and source', async () => {
    const value = await releaseOriginFixture();
    const candidate = await stagedOrigin(value);
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: value.suite.version,
      }),
    ).toEqual({ status: 'not-found', version: value.suite.version });

    const manifest = await promoteReleaseOrigin({
      originRoot: value.originRoot,
      stagedManifestPath: candidate.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    const read = await readReleaseOrigin({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      expectedSuiteDigest: value.suite.suiteDigest,
      now: new Date('2026-08-23T00:00:00.000Z'),
    });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('Expected promoted origin');
    expect(read.manifest.releaseDigest).toBe(manifest.releaseDigest);
    expect(
      await resolveLatestOriginSuiteTag({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toBe(`v${value.suite.version}`);
    /*
     * The refusal carries what the outcome knew. It used to be the status and
     * nothing else, and `digest-mismatch` is the one a consumer meets by
     * following the layout: the channel document carries `releaseDigest` and
     * no suite digest, so passing what is there is the natural move. The
     * message is the only place that can say where the right value lives.
     */
    await expect(
      resolveLatestOriginSuiteTag({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        expectedSuiteDigest: manifest.releaseDigest,
      }),
    ).rejects.toThrow(/digest-mismatch/);
    const refusal = await resolveLatestOriginSuiteTag({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      expectedSuiteDigest: manifest.releaseDigest,
    }).catch((error: unknown) => (error instanceof Error ? error.message : ''));
    expect(refusal).toContain(manifest.releaseDigest);
    expect(refusal).toContain(value.suite.suiteDigest);
    expect(refusal).toContain('releases/<version>.json');
    const fetchedSuite = path.join(value.root, 'fetched-suite');
    await mkdir(fetchedSuite);
    const fetched = await fetchSuite({
      tag: `v${value.suite.version}`,
      staging: fetchedSuite,
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      expectedSuiteDigest: value.suite.suiteDigest,
    });
    expect(fetched.origin).toMatchObject({
      kind: 'internal',
      releaseDigest: manifest.releaseDigest,
      sourceArchiveSha256: manifest.sourceArchive.sha256,
    });
    expect((await verifyDevKitSuite(fetched.manifestPath)).suiteDigest).toBe(
      value.suite.suiteDigest,
    );
    const source = await materializeReleaseOriginSource({
      destination: path.join(value.root, 'source.tar.gz'),
      manifest: read.manifest,
      objectPaths: read.objectPaths,
    });
    expect(await readFile(source.sourceArchivePath, 'utf8')).toBe(`source:${sourceSha}`);
  });

  test('refuses wrong identity, expected digest, expiry and missing objects with typed outcomes', async () => {
    const value = await releaseOriginFixture();
    const candidate = await stagedOrigin(value);
    const manifest = await promoteReleaseOrigin({
      originRoot: value.originRoot,
      stagedManifestPath: candidate.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    const otherPrivate = path.join(value.root, 'other-private.pem');
    const otherPublic = path.join(value.root, 'other-public.pem');
    await generateReleaseOriginIdentity({
      privateKeyPath: otherPrivate,
      publicKeyPath: otherPublic,
    });
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: await readReleaseOriginPublicKey(otherPublic),
        version: value.suite.version,
      }),
    ).toMatchObject({ status: 'identity-mismatch' });
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: value.suite.version,
        expectedSuiteDigest: 'b'.repeat(64),
      }),
    ).toMatchObject({ status: 'digest-mismatch' });
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: value.suite.version,
        now: new Date(expiresAt),
      }),
    ).toEqual({ status: 'expired', version: value.suite.version, expiredAt: expiresAt });
    const missingObject = manifest.suiteAssets[0];
    if (!missingObject) throw new Error('Suite object expected');
    const healthy = await readReleaseOrigin({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      version: value.suite.version,
    });
    if (healthy.status !== 'ok') throw new Error('Expected healthy origin');
    await unlink(healthy.objectPaths[missingObject.name] ?? '');
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: value.suite.version,
      }),
    ).toEqual({
      status: 'partial-publication',
      version: value.suite.version,
      object: missingObject.name,
    });
  });

  test('makes promotion idempotent and refuses different bytes for an immutable version', async () => {
    const value = await releaseOriginFixture();
    const first = await stagedOrigin(value);
    const promoted = await promoteReleaseOrigin({
      originRoot: value.originRoot,
      stagedManifestPath: first.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    const retry = await stagedOrigin(value);
    expect(retry.manifest.releaseDigest).toBe(promoted.releaseDigest);
    await promoteReleaseOrigin({
      originRoot: value.originRoot,
      stagedManifestPath: retry.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });

    const changedSource = path.join(value.root, 'changed-source.tar.gz');
    await copyFile(value.sourceArchivePath, changedSource);
    await writeFile(changedSource, 'different source bytes');
    await expect(
      stageReleaseOrigin({
        originRoot: value.originRoot,
        suiteManifestPath: value.suiteManifestPath,
        sourceArchivePath: changedSource,
        privateKeyPem: value.privateKeyPem,
        producerId: 'release-owner',
        publishedAt,
        expiresAt,
        retentionUntil,
      }),
    ).rejects.toThrow('already published with different or invalid bytes');
  });

  test('a well-shaped record with an invalid validity interval reports a corrupt manifest', async () => {
    const value = await releaseOriginFixture();
    const candidate = await stagedOrigin(value);
    const manifest = await promoteReleaseOrigin({
      originRoot: value.originRoot,
      stagedManifestPath: candidate.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    const input = {
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      version: manifest.version,
    };
    expect((await readReleaseOrigin(input)).status).toBe('ok');
    await writeFile(
      originReleaseManifestPath(value.originRoot, manifest.version),
      JSON.stringify({ ...manifest, expiresAt: manifest.publishedAt }),
    );
    expect(await readReleaseOrigin(input)).toEqual({
      status: 'corrupt-manifest',
      version: manifest.version,
    });
  });

  test('rejects signature corruption and a stable channel rollback', async () => {
    const high = await releaseOriginFixture('1.2.3');
    const highCandidate = await stagedOrigin(high);
    await promoteReleaseOrigin({
      originRoot: high.originRoot,
      stagedManifestPath: highCandidate.stagedManifestPath,
      publicKeyPem: high.publicKeyPem,
    });
    const low = await releaseOriginFixture('1.2.2');
    const lowCandidate = await stageReleaseOrigin({
      originRoot: high.originRoot,
      suiteManifestPath: low.suiteManifestPath,
      sourceArchivePath: low.sourceArchivePath,
      privateKeyPem: high.privateKeyPem,
      producerId: 'release-owner',
      publishedAt,
      expiresAt,
      retentionUntil,
    });
    await expect(
      promoteReleaseOrigin({
        originRoot: high.originRoot,
        stagedManifestPath: lowCandidate.stagedManifestPath,
        publicKeyPem: high.publicKeyPem,
      }),
    ).rejects.toThrow('cannot move stable backward');

    const releasePath = path.join(
      high.originRoot,
      'releases',
      `${high.suite.version}.json`,
    );
    const raw = JSON.parse(await readFile(releasePath, 'utf8'));
    raw.signature = `${raw.signature.startsWith('A') ? 'B' : 'A'}${raw.signature.slice(1)}`;
    await writeFile(releasePath, `${JSON.stringify(raw)}\n`);
    expect(
      await readReleaseOrigin({
        originRoot: high.originRoot,
        publicKeyPem: high.publicKeyPem,
        version: high.suite.version,
      }),
    ).toEqual({ status: 'invalid-signature', version: high.suite.version });
  });

  test('rejects a signed revocation without deleting retained evidence', async () => {
    const value = await releaseOriginFixture();
    const candidate = await stagedOrigin(value);
    const manifest = await promoteReleaseOrigin({
      originRoot: value.originRoot,
      stagedManifestPath: candidate.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    await revokeReleaseOrigin({
      originRoot: value.originRoot,
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      reason: 'operator revoked compromised release',
      privateKeyPem: value.privateKeyPem,
      producerId: 'release-owner',
      revokedAt: '2026-08-24T00:00:00.000Z',
    });
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: manifest.version,
      }),
    ).toEqual({
      status: 'revoked',
      version: manifest.version,
      reason: 'operator revoked compromised release',
      revokedAt: '2026-08-24T00:00:00.000Z',
    });
  });

  test('publishes a signed monotonic channel head and fences a concurrent writer', async () => {
    const value = await releaseOriginFixture();
    const candidate = await stagedOrigin(value);
    const manifest = await publishReleaseOriginVersion({
      originRoot: value.originRoot,
      stagedManifestPath: candidate.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    const promoted = await updateReleaseOriginChannel({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      privateKeyPem: value.privateKeyPem,
      channel: 'stable',
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      receiptDigest: 'b'.repeat(64),
      action: 'promote',
      changedAt: publishedAt,
      producerId: 'release-owner',
    });
    expect(promoted.status).toBe('ok');
    const read = await readReleaseOrigin({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      now: new Date('2026-08-23T00:00:00.000Z'),
    });
    expect(read).toMatchObject({
      status: 'ok',
      channel: { revision: 1, action: 'promote', receiptDigest: 'b'.repeat(64) },
    });
    const channelHead = path.join(value.originRoot, 'channels', 'stable.json');
    const revisionOne = await readFile(channelHead, 'utf8');
    const second = await updateReleaseOriginChannel({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      privateKeyPem: value.privateKeyPem,
      channel: 'stable',
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      receiptDigest: 'c'.repeat(64),
      action: 'promote',
      changedAt: '2026-08-22T01:00:00.000Z',
      producerId: 'release-owner',
    });
    expect(second).toMatchObject({ status: 'ok', statement: { revision: 2 } });
    // A future suffix alone can be an interrupted publication. Observing the
    // signed second head first makes the older head an actual replay instead.
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toMatchObject({ status: 'ok', channel: { revision: 2 } });
    await writeFile(channelHead, revisionOne);
    expect(
      await readReleaseOrigin({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toEqual({ status: 'corrupt-manifest', version: manifest.version });
    const held = await withFileFence({
      lockFile: path.join(value.originRoot, 'locks', 'stable.lock'),
      action: async () =>
        updateReleaseOriginChannel({
          originRoot: value.originRoot,
          publicKeyPem: value.publicKeyPem,
          privateKeyPem: value.privateKeyPem,
          channel: 'stable',
          version: manifest.version,
          releaseDigest: manifest.releaseDigest,
          receiptDigest: 'c'.repeat(64),
          action: 'promote',
          changedAt: publishedAt,
          producerId: 'release-owner',
        }),
    });
    expect(held).toEqual({
      acquired: true,
      value: { status: 'fenced', channel: 'stable' },
    });
  });

  test('rolls stable back only through a signed reasoned monotonic revision', async () => {
    const high = await releaseOriginFixture('1.2.3');
    const highStaged = await stagedOrigin(high);
    const highManifest = await publishReleaseOriginVersion({
      originRoot: high.originRoot,
      stagedManifestPath: highStaged.stagedManifestPath,
      publicKeyPem: high.publicKeyPem,
    });
    const low = await releaseOriginFixture('1.2.2');
    const lowStaged = await stageReleaseOrigin({
      originRoot: high.originRoot,
      suiteManifestPath: low.suiteManifestPath,
      sourceArchivePath: low.sourceArchivePath,
      privateKeyPem: high.privateKeyPem,
      producerId: 'release-owner',
      publishedAt,
      expiresAt,
      retentionUntil,
    });
    const lowManifest = await publishReleaseOriginVersion({
      originRoot: high.originRoot,
      stagedManifestPath: lowStaged.stagedManifestPath,
      publicKeyPem: high.publicKeyPem,
    });
    await updateReleaseOriginChannel({
      originRoot: high.originRoot,
      publicKeyPem: high.publicKeyPem,
      privateKeyPem: high.privateKeyPem,
      channel: 'stable',
      version: highManifest.version,
      releaseDigest: highManifest.releaseDigest,
      receiptDigest: 'a'.repeat(64),
      action: 'promote',
      changedAt: publishedAt,
      producerId: 'release-owner',
    });
    const rollback = await updateReleaseOriginChannel({
      originRoot: high.originRoot,
      publicKeyPem: high.publicKeyPem,
      privateKeyPem: high.privateKeyPem,
      channel: 'stable',
      version: lowManifest.version,
      releaseDigest: lowManifest.releaseDigest,
      receiptDigest: 'b'.repeat(64),
      action: 'rollback',
      reason: 'verified regression in current stable',
      changedAt: '2026-08-23T01:00:00.000Z',
      producerId: 'release-owner',
    });
    expect(rollback).toMatchObject({
      status: 'ok',
      statement: {
        revision: 2,
        action: 'rollback',
        reason: 'verified regression in current stable',
        version: '1.2.2',
      },
    });
    expect(
      await readReleaseOrigin({
        originRoot: high.originRoot,
        publicKeyPem: high.publicKeyPem,
      }),
    ).toMatchObject({
      status: 'ok',
      manifest: { version: '1.2.2' },
      channel: { revision: 2, action: 'rollback' },
    });
  });

  test('rejects a channel update when the verified head changed before the fence', async () => {
    const value = await releaseOriginFixture();
    const candidate = await stagedOrigin(value);
    const manifest = await publishReleaseOriginVersion({
      originRoot: value.originRoot,
      stagedManifestPath: candidate.stagedManifestPath,
      publicKeyPem: value.publicKeyPem,
    });
    const first = await updateReleaseOriginChannel({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      privateKeyPem: value.privateKeyPem,
      channel: 'stable',
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      receiptDigest: 'a'.repeat(64),
      action: 'promote',
      changedAt: publishedAt,
      producerId: 'release-owner',
    });
    if (first.status !== 'ok') throw new Error('fixture promotion was fenced');
    await updateReleaseOriginChannel({
      originRoot: value.originRoot,
      publicKeyPem: value.publicKeyPem,
      privateKeyPem: value.privateKeyPem,
      channel: 'stable',
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      receiptDigest: 'b'.repeat(64),
      action: 'promote',
      changedAt: '2026-08-23T00:01:00.000Z',
      producerId: 'release-owner',
    });
    expect(
      await updateReleaseOriginChannel({
        originRoot: value.originRoot,
        publicKeyPem: value.publicKeyPem,
        privateKeyPem: value.privateKeyPem,
        channel: 'stable',
        version: manifest.version,
        releaseDigest: manifest.releaseDigest,
        receiptDigest: 'c'.repeat(64),
        action: 'rollback',
        reason: 'stale request must not overwrite the newer head',
        changedAt: '2026-08-23T00:02:00.000Z',
        producerId: 'release-owner',
        expectedCurrent: {
          revision: first.statement.revision,
          statementDigest: first.statement.statementDigest,
        },
      }),
    ).toEqual({ status: 'fenced', channel: 'stable' });
  });
});
