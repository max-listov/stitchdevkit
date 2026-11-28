import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { NodeOwnerSourceApproval } from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import { readBoundedRegularBytes } from '../packages/sdk/src/bounded-file.ts';
import {
  ownerSourceExecutionCommand,
  verifyOwnerSourceInstaller,
} from '../scripts/release-owner-bootstrap.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const fifoTest = testRequiring(
  missingFrom(needs.linux(), Bun.which('mkfifo') ? null : 'mkfifo'),
);
const approval: NodeOwnerSourceApproval = {
  schema: 'node-owner-source-approval/v1',
  version: '1.2.3',
  sourceSha: 'a'.repeat(40),
  installerSha256: 'b'.repeat(64),
  suiteDigest: 'c'.repeat(64),
  releaseDigest: 'd'.repeat(64),
  sourceArchiveSha256: 'e'.repeat(64),
  channelStatementDigest: 'f'.repeat(64),
  keyId: '0'.repeat(64),
};

test('the bounded reader accepts exact regular bytes and refuses symlinks and excess bytes', async () => {
  const root = await tempRoot('owner-bounded-file-');
  const file = path.join(root, 'regular');
  await writeFile(file, 'proof');
  expect((await readBoundedRegularBytes(file, 5)).toString()).toBe('proof');
  await expect(readBoundedRegularBytes(file, 4)).rejects.toThrow(
    'Bounded origin file is invalid',
  );
  const alias = path.join(root, 'alias');
  await symlink(file, alias);
  await expect(readBoundedRegularBytes(alias)).rejects.toMatchObject({ code: 'ELOOP' });
});

for (const target of ['installer', 'trust-key'])
  fifoTest(
    `${target} FIFO refuses in both source and independent bootstrap before extraction`,
    async () => {
      const root = await tempRoot('owner-fifo-control-');
      const scratch = path.join(root, 'execution');
      await mkdir(scratch);
      const installer = path.join(scratch, 'installer.tgz');
      const trustKey = path.join(root, 'key.pem');
      const bytes = Buffer.from('not executable archive');
      await writeFile(installer, bytes);
      await writeFile(trustKey, 'not a public key');
      const fifo = path.join(root, 'fifo');
      await requireProcess(['mkfifo', fifo], root);
      const effective = {
        ...approval,
        installerSha256: createHash('sha256').update(bytes).digest('hex'),
      };
      await expect(
        verifyOwnerSourceInstaller({
          installer: target === 'installer' ? fifo : installer,
          trustKey: target === 'trust-key' ? fifo : trustKey,
          originRoot: path.join(root, 'store'),
          approval: effective,
        }),
      ).rejects.toThrow('Bounded origin file is invalid');
      if (target === 'installer') {
        await rm(installer);
        await requireProcess(['mkfifo', installer], root);
      }
      const command = ownerSourceExecutionCommand({
        scratch,
        approval: effective,
        trustKey: target === 'trust-key' ? fifo : trustKey,
        originRoot: path.join(root, 'store'),
        sourceRoot: path.join(root, 'source'),
      });
      const result = await runProcess(['bash', '-c', command], root, {
        timeoutMs: 3_000,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Bounded origin file is invalid');
      await expect(lstat(path.join(scratch, 'package'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(lstat(path.join(scratch, 'approved.tgz'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );
