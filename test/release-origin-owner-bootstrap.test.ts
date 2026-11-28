import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NodeOwnerSourceApprovalSchema } from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import { updateNodeFromOwnerSource } from '../packages/sdk/release/src/node/update/owner-source-update.ts';
import { writeConsumerOriginProfile } from '../packages/sdk/src/consumer-update/origin-profile-write.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { updateReleaseOriginChannel } from '../packages/sdk/src/release-origin-channel.ts';
import { releaseOriginKeyId } from '../packages/sdk/src/release-origin-identity.ts';
import { publishReleaseOriginVersion } from '../packages/sdk/src/release-origin-publish.ts';
import { readReleaseOrigin } from '../packages/sdk/src/release-origin-read.ts';
import { originReleaseManifestPath } from '../packages/sdk/src/release-origin-storage.ts';
import { ownerSourceExecutionCommand } from '../scripts/release-owner-bootstrap.ts';
import { releaseOriginFixture, stagedOrigin } from './fixtures/release-origin-suite.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
async function offered() {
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
  const head = await readReleaseOrigin({
    originRoot: fixture.originRoot,
    publicKeyPem: fixture.publicKeyPem,
  });
  if (head.status !== 'ok' || !head.channel)
    throw new Error('Fixture owner source unavailable');
  const installer = head.manifest.suiteAssets.find((item) => item.name.endsWith('.tgz'));
  if (!installer) throw new Error('Fixture installer unavailable');
  const approval = NodeOwnerSourceApprovalSchema.parse({
    schema: 'node-owner-source-approval/v1',
    version: head.manifest.version,
    sourceSha: head.manifest.sourceSha,
    installerSha256: installer.sha256,
    suiteDigest: head.manifest.suiteDigest,
    releaseDigest: head.manifest.releaseDigest,
    sourceArchiveSha256: head.manifest.sourceArchive.sha256,
    channelStatementDigest: head.channel.statementDigest,
    keyId: releaseOriginKeyId(fixture.publicKeyPem),
  });
  const targetRoot = path.join(fixture.root, 'machine');
  const originRoot = path.join(fixture.root, 'target-origin');
  const trustKey = path.join(fixture.root, 'trust/public.pem');
  await writeConsumerOriginProfile({ originRoot, publicKeyPath: trustKey, targetRoot });
  return {
    fixture,
    head,
    approval,
    input: { sourceRoot: fixture.originRoot, originRoot, trustKey, targetRoot, approval },
  };
}

test('owner reader adopts the two-object source and retains the independently installed key', async () => {
  const value = await offered();
  const before = await readFile(value.input.trustKey, 'utf8');
  const result = await updateNodeFromOwnerSource({ ...value.input, skipUpdate: true });
  expect(result.replication?.status).toBe('replicated');
  expect(result.surface).toBeNull();
  const adopted = await readReleaseOrigin({
    originRoot: value.input.originRoot,
    publicKeyPem: value.fixture.publicKeyPem,
  });
  expect(adopted.status).toBe('ok');
  if (adopted.status !== 'ok') throw new Error('Adopted source unavailable');
  expect(adopted.manifest.suiteAssets).toHaveLength(2);
  expect(await readFile(value.input.trustKey, 'utf8')).toBe(before);
  expect(
    (await updateNodeFromOwnerSource({ ...value.input, skipUpdate: true })).replication
      ?.status,
  ).toBe('already-current');
});
test('signature, source bytes, foreign source identity and changed approval refuse before apply or adoption', async () => {
  for (const failure of [
    'signature',
    'source-object',
    'source-identity',
    'installer-identity',
    'statement-identity',
  ]) {
    const value = await offered();
    let applied = 0;
    const surface: NonNullable<
      Parameters<typeof updateNodeFromOwnerSource>[0]['surface']
    > = async () => {
      applied += 1;
      throw new Error('Unexpected candidate execution');
    };
    let approval = value.approval;
    if (failure === 'signature') {
      const file = originReleaseManifestPath(
        value.fixture.originRoot,
        value.approval.version,
      );
      const manifest = value.head.manifest;
      await writeFile(
        file,
        JSON.stringify({ ...manifest, signature: Buffer.alloc(64).toString('base64') }),
      );
    }
    if (failure === 'source-object') {
      const source = value.head.objectPaths[value.head.manifest.sourceArchive.name];
      if (!source) throw new Error('Missing source object');
      await writeFile(source, 'corrupt source');
    }
    if (failure === 'source-identity')
      approval = { ...approval, sourceSha: '1'.repeat(40) };
    if (failure === 'installer-identity')
      approval = { ...approval, installerSha256: '2'.repeat(64) };
    if (failure === 'statement-identity')
      approval = { ...approval, channelStatementDigest: '3'.repeat(64) };
    await expect(
      updateNodeFromOwnerSource({ ...value.input, approval, surface }),
    ).rejects.toThrow('owner-source-');
    expect(applied).toBe(0);
    expect(
      await Bun.file(path.join(value.input.originRoot, 'channels/stable.json')).exists(),
    ).toBe(false);
  }
});
test('a foreign target-held trust key refuses; no payload key can replace it', async () => {
  const value = await offered();
  const other = await releaseOriginFixture('0.224.0');
  await writeFile(value.input.trustKey, other.publicKeyPem);
  await expect(
    updateNodeFromOwnerSource({ ...value.input, skipUpdate: true }),
  ).rejects.toThrow('owner-source-trust-key-mismatch');
  expect(await readFile(value.input.trustKey, 'utf8')).toBe(other.publicKeyPem);
  expect(await Bun.file(value.input.originRoot).exists()).toBe(false);
});
test('target binding mismatch refuses before signed store adoption', async () => {
  const value = await offered();
  await writeConsumerOriginProfile({
    originRoot: path.join(value.fixture.root, 'foreign-origin'),
    publicKeyPath: value.input.trustKey,
    targetRoot: value.input.targetRoot,
  });
  await expect(updateNodeFromOwnerSource(value.input)).rejects.toThrow(
    'owner-source-target-binding-mismatch',
  );
  expect(await Bun.file(value.input.originRoot).exists()).toBe(false);
});
test('target transport checksum and foreign key refusal precede extraction and owner entry execution', async () => {
  const value = await offered();
  const scratch = await tempRoot('owner-carrier-refusal-');
  await mkdir(path.join(scratch, 'execution'));
  await writeFile(path.join(scratch, 'execution/installer.tgz'), 'unapproved archive');
  const command = ownerSourceExecutionCommand({
    scratch: path.join(scratch, 'execution'),
    ...value.input,
  });
  await expect(requireProcess(['bash', '-c', command], scratch)).rejects.toThrow(
    'owner-source-installer-digest-mismatch',
  );
  expect(await Bun.file(path.join(scratch, 'execution/package')).exists()).toBe(false);
  expect(await Bun.file(path.join(scratch, 'execution/approval.json')).exists()).toBe(
    false,
  );
  const other = await releaseOriginFixture('0.224.0');
  await writeFile(value.input.trustKey, other.publicKeyPem);
  const approvedBytes = {
    ...value.approval,
    installerSha256: await fileSha256(path.join(scratch, 'execution/installer.tgz')),
  };
  const foreignKey = ownerSourceExecutionCommand({
    scratch: path.join(scratch, 'execution'),
    ...value.input,
    approval: approvedBytes,
  });
  await expect(requireProcess(['bash', '-c', foreignKey], scratch)).rejects.toThrow(
    'owner-source-trust-key-mismatch',
  );
  expect(await Bun.file(path.join(scratch, 'execution/package')).exists()).toBe(false);
  expect(await Bun.file(path.join(scratch, 'execution/approval.json')).exists()).toBe(
    false,
  );
  expect(await Bun.file(path.join(scratch, 'execution/approved.tgz')).exists()).toBe(
    false,
  );
});

test.each(['trust-key', 'profile', 'source-object'])(
  'the final surface boundary refuses changed %s authority',
  async (failure) => {
    const value = await offered();
    let boundaryReached = 0;
    const surface: NonNullable<
      Parameters<typeof updateNodeFromOwnerSource>[0]['surface']
    > = async (input) => {
      if (failure === 'trust-key') {
        const other = await releaseOriginFixture('0.224.0');
        await writeFile(value.input.trustKey, other.publicKeyPem);
      }
      if (failure === 'profile')
        await writeConsumerOriginProfile({
          originRoot: path.join(value.fixture.root, 'moved-origin'),
          publicKeyPath: value.input.trustKey,
          targetRoot: value.input.targetRoot,
        });
      if (failure === 'source-object') {
        const object = value.head.objectPaths[value.head.manifest.sourceArchive.name];
        if (!object) throw new Error('Missing source object');
        await writeFile(object, 'moved after initial proof');
      }
      if (!input.revalidateAuthority)
        throw new Error('The final authority check is missing');
      await input.revalidateAuthority();
      boundaryReached += 1;
      throw new Error('Unexpected surface switch');
    };
    await expect(updateNodeFromOwnerSource({ ...value.input, surface })).rejects.toThrow(
      'owner-source-',
    );
    expect(boundaryReached).toBe(0);
  },
);
