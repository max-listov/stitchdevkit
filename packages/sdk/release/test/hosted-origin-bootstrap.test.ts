import { expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promoteReleaseOrigin } from 'stitchdevkit';
import {
  publishedAt,
  releaseOriginFixture,
  stagedOrigin,
} from '../../../../test/fixtures/release-origin-suite.ts';
import { updateReleaseOriginChannel } from '../../test/fixtures/release-origin-channel.ts';
import { bootstrapHostedConsumerOrigin } from '../src/transports/hosted-origin.ts';

test('hosted bootstrap accepts independently pinned origin and refuses foreign trust or coordinates', async () => {
  const value = await releaseOriginFixture();
  const candidate = await stagedOrigin(value);
  const manifest = await promoteReleaseOrigin({
    originRoot: value.originRoot,
    stagedManifestPath: candidate.stagedManifestPath,
    publicKeyPem: value.publicKeyPem,
  });
  await rm(path.join(value.originRoot, 'channels', 'stable.json'));
  await updateReleaseOriginChannel({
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
  const approvedPublicKeyPath = path.join(value.root, 'approved.pem');
  await writeFile(approvedPublicKeyPath, value.publicKeyPem);
  const input = {
    stagingRoot: value.originRoot,
    originRoot: path.join(value.root, 'replica'),
    approvedPublicKeyPath,
    expectedVersion: value.suite.version,
    expectedSuiteDigest: value.suite.suiteDigest,
    carrier: 'approved-operator-artifact',
    targetRoot: path.join(value.root, 'machine'),
  };
  await expect(
    bootstrapHostedConsumerOrigin({ ...input, expectedSuiteDigest: 'f'.repeat(64) }),
  ).rejects.toThrow('hosted-origin-refused');
  const foreign = await releaseOriginFixture('1.2.4');
  await writeFile(approvedPublicKeyPath, foreign.publicKeyPem);
  await expect(bootstrapHostedConsumerOrigin(input)).rejects.toThrow(
    'hosted-origin-refused',
  );
  await writeFile(approvedPublicKeyPath, value.publicKeyPem);
  const result = await bootstrapHostedConsumerOrigin(input);
  expect(result.replica.status).toBe('replicated');
  expect(result.replica.receipt.version).toBe(value.suite.version);
});
