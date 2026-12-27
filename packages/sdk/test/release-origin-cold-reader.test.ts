import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { durableFiles } from '../src/durable-file.ts';
import { ReleaseOriginReadOutcomeSchema } from '../src/release-origin-contract.ts';
import { replicateReleaseOrigin } from '../src/release-origin-replica.ts';
import {
  OriginReplicaReceiptSchema,
  originReplicaReceiptPath,
  readOriginReplicaReceipt,
} from '../src/release-origin-replica-receipt.ts';
import { identity, publish } from './fixtures/release-origin-replica.ts';

async function coldRead(originRoot: string, publicKeyFile: string, version?: string) {
  const { stdout, stderr, exitCode } = await runProcess(
    [
      process.execPath,
      path.join(import.meta.dir, 'fixtures/release-origin-cold-read.ts'),
      originRoot,
      publicKeyFile,
      ...(version ? [version] : []),
    ],
    process.cwd(),
    { timeoutMs: 5_000 },
  );
  expect(exitCode).toBe(0);
  expect(stderr).toBe('');
  return ReleaseOriginReadOutcomeSchema.parse(JSON.parse(stdout));
}

test('a fresh reader refuses replay below its persistent replica floor while allowing historical version reads', async () => {
  const value = await identity();
  const originRoot = path.join(value.root, 'origin');
  const replicaRoot = path.join(value.root, 'replica');
  await publish({
    ...value,
    originRoot,
    version: '1.0.0',
    changedAt: '2026-08-01T00:00:00.000Z',
  });
  await replicateReleaseOrigin({
    sourceRoot: originRoot,
    targetRoot: replicaRoot,
    publicKeyPem: value.publicKeyPem,
    source: 'first',
  });
  const firstHead = await readFile(path.join(replicaRoot, 'channels/stable.json'));
  await publish({
    ...value,
    originRoot,
    version: '2.0.0',
    changedAt: '2026-08-02T00:00:00.000Z',
  });
  await replicateReleaseOrigin({
    sourceRoot: originRoot,
    targetRoot: replicaRoot,
    publicKeyPem: value.publicKeyPem,
    source: 'second',
  });
  const receiptRead = await readOriginReplicaReceipt(replicaRoot);
  expect(receiptRead).toMatchObject({
    status: 'ok',
    receipt: { revision: 2, highestRevisionSeen: 2 },
  });
  if (receiptRead.status !== 'ok') throw new Error('Expected replica receipt');
  const receipt = receiptRead.receipt;
  await writeFile(path.join(replicaRoot, 'channels/stable.json'), firstHead);
  const keyFile = path.join(value.root, 'trust/public.pem');
  expect(await coldRead(replicaRoot, keyFile)).toMatchObject({
    status: 'corrupt-manifest',
    version: '1.0.0',
  });
  expect(await coldRead(replicaRoot, keyFile, '1.0.0')).toMatchObject({
    status: 'ok',
    manifest: { version: '1.0.0' },
    channel: null,
  });
  await writeFile(
    originReplicaReceiptPath(replicaRoot),
    JSON.stringify(OriginReplicaReceiptSchema.parse({ ...receipt, revision: 1 })),
  );
  expect(await coldRead(replicaRoot, keyFile)).toMatchObject({
    status: 'corrupt-manifest',
  });
  for (const differentContext of [{ keyId: '0'.repeat(64) }, { channel: 'other' }]) {
    await writeFile(
      originReplicaReceiptPath(replicaRoot),
      JSON.stringify(
        OriginReplicaReceiptSchema.parse({ ...receipt, ...differentContext }),
      ),
    );
    expect(await coldRead(replicaRoot, keyFile)).toMatchObject({
      status: 'ok',
      channel: { revision: 1 },
    });
  }
});

test('a fresh reader accepts an interrupted future append when the published head and receipt remain at revision one', async () => {
  const value = await identity();
  const originRoot = path.join(value.root, 'origin');
  const replicaRoot = path.join(value.root, 'replica');
  await publish({
    ...value,
    originRoot,
    version: '1.0.0',
    changedAt: '2026-08-01T00:00:00.000Z',
  });
  await replicateReleaseOrigin({
    sourceRoot: originRoot,
    targetRoot: replicaRoot,
    publicKeyPem: value.publicKeyPem,
    source: 'first',
  });
  await publish({
    ...value,
    originRoot,
    version: '2.0.0',
    changedAt: '2026-08-02T00:00:00.000Z',
  });
  const originalReplace = durableFiles.replace;
  durableFiles.replace = async (content, destination) => {
    if (destination === path.join(replicaRoot, 'channels/stable.json'))
      throw new Error('fixture interrupted publication');
    return originalReplace(content, destination);
  };
  try {
    await expect(
      replicateReleaseOrigin({
        sourceRoot: originRoot,
        targetRoot: replicaRoot,
        publicKeyPem: value.publicKeyPem,
        source: 'interrupted',
      }),
    ).rejects.toThrow('fixture interrupted publication');
  } finally {
    durableFiles.replace = originalReplace;
  }
  expect(await readOriginReplicaReceipt(replicaRoot)).toMatchObject({
    status: 'ok',
    receipt: { revision: 1, highestRevisionSeen: 1 },
  });
  expect(
    await Bun.file(
      path.join(replicaRoot, 'channels/stable/revisions/000000000002.json'),
    ).exists(),
  ).toBe(true);
  expect(
    await coldRead(replicaRoot, path.join(value.root, 'trust/public.pem')),
  ).toMatchObject({ status: 'ok', channel: { revision: 1 } });
});
