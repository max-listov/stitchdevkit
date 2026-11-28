import { expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { releaseOriginKeyId } from '../../src/release-origin-identity.ts';
import { readReleaseOrigin } from '../../src/release-origin-read.ts';
import { NodeOwnerSourceApprovalSchema } from '../src/node/update/owner-source-identity.ts';
import {
  NODE_OWNER_SOURCE_UPDATE_USAGE,
  runNodeOwnerSourceUpdate,
} from '../src/node/update/owner-source-update-cli.ts';
import { createUpdateNode, offerUpdateRelease } from './fixtures/node-update-origin.ts';

async function approved() {
  const node = await createUpdateNode(null);
  await offerUpdateRelease({ ...node, version: '9.0.1' });
  const head = await readReleaseOrigin({
    originRoot: node.originRoot,
    publicKeyPem: node.publicKeyPem,
  });
  if (head.status !== 'ok' || !head.channel)
    throw new Error('Signed fixture head unavailable');
  const installer = head.manifest.suiteAssets.find(
    (asset) => asset.name === 'stitchdevkit-9.0.1.tgz',
  );
  if (!installer) throw new Error('Signed fixture installer missing');
  const approval = NodeOwnerSourceApprovalSchema.parse({
    schema: 'node-owner-source-approval/v1',
    version: head.manifest.version,
    sourceSha: head.manifest.sourceSha,
    installerSha256: installer.sha256,
    suiteDigest: head.manifest.suiteDigest,
    releaseDigest: head.manifest.releaseDigest,
    sourceArchiveSha256: head.manifest.sourceArchive.sha256,
    channelStatementDigest: head.channel.statementDigest,
    keyId: releaseOriginKeyId(node.publicKeyPem),
  });
  const file = path.join(node.root, 'approval.json');
  await writeFile(file, JSON.stringify(approval));
  const args = [
    '--source-root',
    node.originRoot,
    '--origin-root',
    node.originRoot,
    '--trust-key',
    node.publicKeyPath,
    '--approval',
    file,
    '--no-update',
  ];
  return { node, file, approval, args };
}

test('the owning CLI accepts a genuinely signed frozen source without installing a surface', async () => {
  const { node, args } = await approved();
  const before = await readFile(node.publicKeyPath);
  const exitCode = await runNodeOwnerSourceUpdate([
    ...args,
    '--target-root',
    node.targetRoot,
    '--home-directory',
    node.root,
    '--runtime',
    process.execPath,
  ]);
  expect(exitCode).toBe(0);
  expect(await readFile(node.publicKeyPath)).toEqual(before);
  expect(await Bun.file(path.join(node.libraryRoot, 'current')).exists()).toBe(false);
});

/** The usage the command prints and the reason beneath it. */
async function refusal(args: string[]) {
  try {
    await runNodeOwnerSourceUpdate(args);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { message: error.message, reason: String(error.cause) };
  }
  throw new Error(`the options were accepted: ${args.join(' ')}`);
}

test('unknown, repeated and incomplete options fail before any source admission, with the usage and the reason', async () => {
  const refusals: Array<[string[], string]> = [
    [['--shell', 'true'], 'Unknown option "--shell"'],
    [['--source-root', '/unused', '--source-root', '/other'], 'was passed 2 times'],
    [['--origin-root'], '--origin-root requires a value'],
    [['--trust-key', '--no-update'], '--trust-key requires a value'],
    [['--json'], 'no presentation options'],
  ];
  for (const [args, reason] of refusals) {
    const refused = await refusal([...args]);
    expect(refused.message).toBe(NODE_OWNER_SOURCE_UPDATE_USAGE);
    expect(refused.reason).toContain(reason);
  }
  const empty = await refusal([]);
  expect(empty.message).toBe(NODE_OWNER_SOURCE_UPDATE_USAGE);
  for (const missing of ['source-root', 'origin-root', 'trust-key', 'approval'])
    expect(empty.reason).toContain(missing);
  const setup = await approved();
  const partial = await refusal(['--approval', setup.file]);
  expect(partial.reason).toContain('source-root');
  expect(partial.reason).not.toContain('approval');
});

test('the usage names every option the command accepts', () => {
  for (const option of [
    '--source-root',
    '--origin-root',
    '--trust-key',
    '--approval',
    '--target-root',
    '--home-directory',
    '--runtime',
    '--no-update',
  ])
    expect(NODE_OWNER_SOURCE_UPDATE_USAGE).toContain(option);
});

test('approval bytes must be bounded and regular before their identity is trusted', async () => {
  const setup = await approved();
  await writeFile(setup.file, ' '.repeat(16_385));
  await expect(runNodeOwnerSourceUpdate(setup.args)).rejects.toThrow(
    'Bounded origin file is invalid',
  );
  await writeFile(setup.file, '{ invalid JSON');
  await expect(runNodeOwnerSourceUpdate(setup.args)).rejects.toThrow();
  const linked = path.join(setup.node.root, 'linked-approval.json');
  await symlink(setup.file, linked);
  const args = setup.args.map((value) => (value === setup.file ? linked : value));
  await expect(runNodeOwnerSourceUpdate(args)).rejects.toThrow();
  const directory = path.join(setup.node.root, 'approval-directory');
  await mkdir(directory);
  await expect(
    runNodeOwnerSourceUpdate(
      setup.args.map((value) => (value === setup.file ? directory : value)),
    ),
  ).rejects.toThrow('Bounded origin file is invalid');
});

test('a wrong frozen installer digest and a foreign retained trust key refuse without installation', async () => {
  const setup = await approved();
  const before = await readFile(setup.node.publicKeyPath);
  await writeFile(
    setup.file,
    JSON.stringify({ ...setup.approval, installerSha256: '0'.repeat(64) }),
  );
  await expect(runNodeOwnerSourceUpdate(setup.args)).rejects.toThrow(
    'owner-source-approved-installer-mismatch',
  );
  await writeFile(setup.file, JSON.stringify(setup.approval));
  const foreign = await createUpdateNode(null);
  await expect(
    runNodeOwnerSourceUpdate(
      setup.args.map((value) =>
        value === setup.node.publicKeyPath ? foreign.publicKeyPath : value,
      ),
    ),
  ).rejects.toThrow('owner-source-trust-key-mismatch');
  expect(await readFile(setup.node.publicKeyPath)).toEqual(before);
  expect(await Bun.file(path.join(setup.node.libraryRoot, 'current')).exists()).toBe(
    false,
  );
});
