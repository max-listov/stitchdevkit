import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { canonicalDigest } from '../packages/sdk/src/canonical-json.ts';
import { verifyReleaseOriginChannelStatement } from '../packages/sdk/src/release-origin-channel-identity.ts';
import {
  releaseOriginKeyId,
  signReleaseOriginValue,
} from '../packages/sdk/src/release-origin-identity.ts';
import { verifyReleaseOriginManifestIdentity } from '../packages/sdk/src/release-origin-record.ts';
import { releaseOriginFixture, stagedOrigin } from './fixtures/release-origin-suite.ts';

/*
 * Nodes are installed before the producer that signs their next release. In 0.224 a node of 0.223
 * refused the new release outright, and a bridge had to carry a newer updater onto every node.
 * A reader now checks the fields it knows and lets the signature cover every field written, so a
 * record a newer producer extends is read, and a change to the field it does not know is still a
 * broken signature.
 */

/** A record as a newer producer writes it: one more field, digested and signed with the rest. */
function extended(
  record: Record<string, unknown>,
  input: { digestKey: string; privateKeyPem: string },
): Record<string, unknown> {
  const { [input.digestKey]: _digest, signature: _signature, ...content } = record;
  const future = { ...content, deliveredBy: { contract: 2, channels: ['canary'] } };
  const digest = canonicalDigest(future);
  const signature = signReleaseOriginValue(
    { ...future, [input.digestKey]: digest },
    input.privateKeyPem,
  );
  return { ...future, [input.digestKey]: digest, signature };
}

test('a release manifest with a field this reader does not know is read, and that field is signed', async () => {
  const fixture = await releaseOriginFixture('0.225.0');
  const staged = await stagedOrigin(fixture);
  const written = JSON.parse(await readFile(staged.stagedManifestPath, 'utf8'));
  /* What every published release is: no unknown field, the same digest as before. */
  expect(
    verifyReleaseOriginManifestIdentity({
      raw: written,
      publicKeyPem: fixture.publicKeyPem,
      requestedVersion: '0.225.0',
    }),
  ).toMatchObject({ version: '0.225.0', releaseDigest: written.releaseDigest });
  const newer = extended(written, {
    digestKey: 'releaseDigest',
    privateKeyPem: fixture.privateKeyPem,
  });
  expect(
    verifyReleaseOriginManifestIdentity({
      raw: newer,
      publicKeyPem: fixture.publicKeyPem,
      requestedVersion: '0.225.0',
    }),
  ).toMatchObject({ version: '0.225.0', releaseDigest: newer.releaseDigest });
  expect(
    verifyReleaseOriginManifestIdentity({
      raw: { ...newer, deliveredBy: { contract: 3, channels: ['canary'] } },
      publicKeyPem: fixture.publicKeyPem,
      requestedVersion: '0.225.0',
    }),
  ).toMatchObject({ status: 'corrupt-manifest' });
}, 60_000);

test('a channel statement extended by a newer producer verifies, and its new field is covered', async () => {
  const fixture = await releaseOriginFixture('0.225.0');
  await stagedOrigin(fixture);
  const content = {
    schemaVersion: 1,
    channel: 'stable',
    revision: 1,
    version: '0.225.0',
    releaseDigest: 'a'.repeat(64),
    receiptDigest: 'b'.repeat(64),
    previousStatementDigest: null,
    action: 'promote',
    reason: null,
    changedAt: '2026-10-13T00:00:00.000Z',
    producer: {
      id: 'release-owner',
      algorithm: 'ed25519',
      keyId: releaseOriginKeyId(fixture.publicKeyPem),
    },
  };
  const statementDigest = canonicalDigest(content);
  const current = {
    ...content,
    statementDigest,
    signature: signReleaseOriginValue(
      { ...content, statementDigest },
      fixture.privateKeyPem,
    ),
  };
  expect(
    verifyReleaseOriginChannelStatement({
      raw: current,
      publicKeyPem: fixture.publicKeyPem,
    })?.statementDigest,
  ).toBe(statementDigest);
  const newer = extended(current, {
    digestKey: 'statementDigest',
    privateKeyPem: fixture.privateKeyPem,
  });
  expect(
    verifyReleaseOriginChannelStatement({
      raw: newer,
      publicKeyPem: fixture.publicKeyPem,
    })?.version,
  ).toBe('0.225.0');
  expect(
    verifyReleaseOriginChannelStatement({
      raw: { ...newer, deliveredBy: { contract: 2, channels: ['stable'] } },
      publicKeyPem: fixture.publicKeyPem,
    }),
  ).toBeNull();
}, 60_000);
