import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { writeSupplyPackage } from '../../../test/fixtures/supply-package.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { issueConsumerUpdateAuthority } from '../src/consumer-update/issue-update-authority.ts';
import {
  ConsumerUpdateAuthoritySchema,
  verifyConsumerUpdateAuthority,
} from '../src/consumer-update/update-authority.ts';
import { consumerUpdaterRuntimeDigest } from '../src/consumer-update/updater-runtime-digest.ts';
import { writeFileExactMode } from '../src/exact-mode-file.ts';

const tempRoot = temporaryRoots();

test('owning origin CLI issues a scoped admission only from fresh exact cutover evidence', async () => {
  const root = await tempRoot('update-admission-owner-');
  const keys = generateKeyPairSync('ed25519');
  const privateKeyPath = path.join(root, 'owner.pem');
  await writeFileExactMode(
    privateKeyPath,
    String(keys.privateKey.export({ type: 'pkcs8', format: 'pem' })),
    { mode: 0o600 },
  );
  const publicKeyPem = String(keys.publicKey.export({ type: 'spki', format: 'pem' }));
  // The command runs from the author tree; the updater it vouches for is a runtime as the packer writes it.
  const cliRoot = path.resolve(import.meta.dir, '..');
  const updaterRoot = path.join(root, 'updater');
  await writeSupplyPackage({
    directory: updaterRoot,
    version: '0.0.1',
    files: { 'src/index.js': 'export {};\n' },
  });
  const updaterDigest = await consumerUpdaterRuntimeDigest(updaterRoot);
  const evidencePath = path.join(root, 'cutover.json');
  const evidence = {
    schema: 'consumer-updater-cutover/v1',
    consumerRoot: root,
    updaterDigest,
    soleMutatorRevision: updaterDigest,
    capturedAt: new Date().toISOString(),
  };
  await writeFile(evidencePath, JSON.stringify(evidence));
  const outputPath = path.join(root, 'admission.json');
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const command = await runProcess(
    [
      process.execPath,
      path.join(cliRoot, 'src/release-origin-cli.ts'),
      'update-admission',
      '--consumer-root',
      root,
      '--updater-root',
      updaterRoot,
      '--quiescence-evidence',
      evidencePath,
      '--private-key',
      privateKeyPath,
      '--expires',
      expiresAt,
      '--output',
      outputPath,
    ],
    root,
  );
  expect(command.exitCode).toBe(0);
  expect(JSON.parse(command.stdout).status).toBe('issued');
  const receipt = ConsumerUpdateAuthoritySchema.parse(
    JSON.parse(await readFile(outputPath, 'utf8')),
  );
  const authority = { receipt, publicKeyPem };
  expect(() =>
    verifyConsumerUpdateAuthority(authority, { consumerRoot: root, updaterDigest }),
  ).not.toThrow();
  expect(() =>
    verifyConsumerUpdateAuthority(authority, {
      consumerRoot: root,
      updaterDigest: '0'.repeat(64),
    }),
  ).toThrow('root or updater revision refused');
  await writeFile(
    evidencePath,
    JSON.stringify({ ...evidence, capturedAt: new Date(0).toISOString() }),
  );
  await expect(
    issueConsumerUpdateAuthority({
      consumerRoot: root,
      updaterRoot,
      evidencePath,
      privateKeyPath,
      expiresAt,
      outputPath,
    }),
  ).rejects.toThrow('not fresh');
  expect(await readFile(outputPath, 'utf8')).toBe(
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
});
