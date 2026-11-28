import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NodeOwnerSourceApprovalSchema } from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { updateReleaseOriginChannel } from '../packages/sdk/src/release-origin-channel.ts';
import { releaseOriginKeyId } from '../packages/sdk/src/release-origin-identity.ts';
import { publishReleaseOriginVersion } from '../packages/sdk/src/release-origin-publish.ts';
import {
  freezeOwnerSourceApproval,
  frozenOwnerSourcePaths,
} from '../scripts/release-owner-approval.ts';
import { releaseOriginFixture, stagedOrigin } from './fixtures/release-origin-suite.ts';

/*
 * A replica installs the owner source only against an approval naming its exact bytes, and the
 * carrier never writes one. The release owner freezes it from the origin it has just signed, and
 * only for the sealed version of the sealed candidate.
 */

async function published() {
  const fixture = await releaseOriginFixture('0.224.0');
  const staged = await stagedOrigin(fixture);
  const publication = await publishReleaseOriginVersion({
    originRoot: fixture.originRoot,
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: fixture.publicKeyPem,
  });
  await updateReleaseOriginChannel({
    originRoot: fixture.originRoot,
    publicKeyPem: fixture.publicKeyPem,
    privateKeyPem: fixture.privateKeyPem,
    channel: 'stable',
    version: publication.version,
    releaseDigest: publication.releaseDigest,
    receiptDigest: 'b'.repeat(64),
    action: 'promote',
    changedAt: new Date().toISOString(),
    producerId: 'fixture owner',
  });
  const publicKeyPath = path.join(fixture.root, 'trust/public.pem');
  await mkdir(path.dirname(publicKeyPath), { recursive: true });
  await writeFile(publicKeyPath, fixture.publicKeyPem);
  const stateRoot = path.join(fixture.root, 'state');
  await mkdir(path.join(stateRoot, '0.224.0'), { recursive: true });
  const manifest = JSON.parse(await readFile(staged.stagedManifestPath, 'utf8'));
  return {
    fixture,
    profile: {
      originRoot: fixture.originRoot,
      publicKeyPath,
      stateRoot,
      version: '0.224.0',
      candidateSha: String(manifest.sourceSha),
    },
  };
}

test('the owner freezes the approval and the installer it names from the signed release', async () => {
  const { fixture, profile } = await published();
  const approval = await freezeOwnerSourceApproval(profile);
  const frozen = frozenOwnerSourcePaths(profile);
  expect(
    NodeOwnerSourceApprovalSchema.parse(
      JSON.parse(await readFile(frozen.approval, 'utf8')),
    ),
  ).toEqual(approval);
  expect(approval.version).toBe('0.224.0');
  expect(approval.sourceSha).toBe(profile.candidateSha);
  expect(approval.keyId).toBe(releaseOriginKeyId(fixture.publicKeyPem));
  /* The frozen installer is the very object the approval names. */
  expect(await fileSha256(frozen.installer)).toBe(approval.installerSha256);
  expect((await stat(frozen.approval)).mode & 0o777).toBe(0o600);
}, 60_000);

test('another version or another candidate is refused before anything is frozen', async () => {
  const { profile } = await published();
  await expect(
    freezeOwnerSourceApproval({ ...profile, version: '0.225.0' }),
  ).rejects.toThrow('owner-approval-not-the-sealed-release');
  await expect(
    freezeOwnerSourceApproval({ ...profile, candidateSha: 'f'.repeat(40) }),
  ).rejects.toThrow('owner-approval-not-the-sealed-candidate');
  expect(await Bun.file(frozenOwnerSourcePaths(profile).approval).exists()).toBeFalse();
}, 60_000);
