import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { releaseOriginKeyId } from '../packages/sdk/src/release-origin-identity.ts';
import { ownerSourceExecutionCommand } from '../scripts/release-owner-bootstrap.ts';
import { prepareSdkFixture } from './fixtures/pack-sdk-artifact.ts';
import { releaseOriginFixture } from './fixtures/release-origin-suite.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * The package declares its ordinary dependencies and does not vendor them. On 2026-10-13 the
 * carried 0.224.0 installer was unpacked with `tar` and its entry stopped on every node at
 * `Cannot find module 'stitchkit/cli'`. The real packed archive goes through the very command a
 * replica runs: its entry loads and reaches the owner-source check itself.
 */

const root = temporaryRoots();
const fileInputs = temporaryRoots({ lifetime: 'file' });

test('the carried installer runs its entry with the dependencies its package pins', async () => {
  const descriptorFile =
    Bun.env.DEVKIT_TEST_PREPARED_SDK ??
    (await prepareSdkFixture(
      path.resolve(import.meta.dir, '../packages/sdk'),
      await fileInputs('owner-installer-sdk-'),
    ));
  const archive = JSON.parse(await readFile(descriptorFile, 'utf8')).archivePath;
  const fixture = await releaseOriginFixture('0.224.0');
  const owned = await root('owner-installer-dependencies-');
  const scratch = path.join(owned, 'execution');
  await mkdir(scratch);
  await writeFile(path.join(scratch, 'installer.tgz'), await readFile(archive));
  const trustKey = path.join(owned, 'trust.pem');
  await writeFile(trustKey, fixture.publicKeyPem);
  const command = ownerSourceExecutionCommand({
    scratch,
    approval: {
      schema: 'node-owner-source-approval/v1',
      version: '0.224.0',
      sourceSha: 'a'.repeat(40),
      installerSha256: await fileSha256(archive),
      suiteDigest: 'c'.repeat(64),
      releaseDigest: 'd'.repeat(64),
      sourceArchiveSha256: 'e'.repeat(64),
      channelStatementDigest: 'f'.repeat(64),
      keyId: releaseOriginKeyId(fixture.publicKeyPem),
    },
    trustKey,
    sourceRoot: path.join(owned, 'absent-source'),
    originRoot: path.join(owned, 'absent-origin'),
    skipUpdate: true,
  });
  const result = await runProcess(['bash', '-c', command], owned, {
    timeoutMs: 300_000,
  });
  expect(result.stderr).not.toContain('Cannot find module');
  /* The entry ran: it refused the absent source by its own check, not by a missing module. */
  expect(result.stderr).toContain('owner-source-refused');
  expect(result.exitCode).not.toBe(0);
}, 360_000);
