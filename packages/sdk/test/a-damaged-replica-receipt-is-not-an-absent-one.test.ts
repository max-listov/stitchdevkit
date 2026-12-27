import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readReleaseOrigin } from '../src/release-origin-read.ts';
import {
  readOriginFreshness,
  readOriginRevisionFloor,
  replicateReleaseOrigin,
} from '../src/release-origin-replica.ts';
import {
  originReplicaReceiptPath,
  readOriginReplicaReceipt,
} from '../src/release-origin-replica-receipt.ts';
import { identity, publish } from './fixtures/release-origin-replica.ts';

const DAMAGES = {
  'invalid JSON': (file: string) => writeFile(file, '{not json'),
  'a schema-invalid document': (file: string) => writeFile(file, '{"schema":"other"}'),
  'an empty file': (file: string) => writeFile(file, ''),
  'a symlink where the file belongs': (file: string) => symlink('/etc/hostname', file),
  'a directory where the file belongs': (file: string) => mkdir(file),
};

/** An origin replicated once, so its replica root holds a genuine receipt at revision 1. */
async function replica() {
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
  return { ...value, originRoot, replicaRoot };
}

describe('a replica receipt that exists but cannot be trusted is unavailable, never absent', () => {
  test('a genuine receipt reads as ok and a root without one reads as absent', async () => {
    const value = await replica();
    expect(await readOriginReplicaReceipt(value.replicaRoot)).toMatchObject({
      status: 'ok',
      receipt: { revision: 1, highestRevisionSeen: 1 },
    });
    expect(await readOriginReplicaReceipt(value.originRoot)).toEqual({
      status: 'absent',
    });
  });

  for (const [damage, apply] of Object.entries(DAMAGES)) {
    test(`${damage} reads as unavailable with its cause and refuses every guard`, async () => {
      const value = await replica();
      const file = originReplicaReceiptPath(value.replicaRoot);
      await rm(file);
      await apply(file);

      const read = await readOriginReplicaReceipt(value.replicaRoot);
      expect(read.status).toBe('unavailable');
      if (read.status === 'unavailable') expect(read.cause).toBeDefined();

      await expect(
        readOriginRevisionFloor({
          originRoot: value.replicaRoot,
          publicKeyPem: value.publicKeyPem,
        }),
      ).rejects.toMatchObject({
        message: 'release-origin-replica-receipt-unavailable',
        cause: expect.anything(),
      });
      await expect(
        readReleaseOrigin({
          originRoot: value.replicaRoot,
          publicKeyPem: value.publicKeyPem,
        }),
      ).rejects.toThrow('release-origin-replica-receipt-unavailable');
      await expect(
        replicateReleaseOrigin({
          sourceRoot: value.originRoot,
          targetRoot: value.replicaRoot,
          publicKeyPem: value.publicKeyPem,
          source: 'again',
        }),
      ).rejects.toThrow('release-origin-replica-receipt-unavailable');
      expect(
        await readOriginFreshness({
          originRoot: value.replicaRoot,
          publicKeyPem: value.publicKeyPem,
        }),
      ).toMatchObject({ status: 'unreadable' });
    });
  }

  test('the same guards pass once the damage is a genuine absence', async () => {
    const value = await replica();
    await rm(originReplicaReceiptPath(value.replicaRoot));
    expect(
      await readOriginRevisionFloor({
        originRoot: value.replicaRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toBe(1);
    expect(
      await readReleaseOrigin({
        originRoot: value.replicaRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toMatchObject({ status: 'ok' });
    expect(
      await readOriginFreshness({
        originRoot: value.replicaRoot,
        publicKeyPem: value.publicKeyPem,
      }),
    ).toMatchObject({ status: 'readable', role: 'source' });
  });
});
